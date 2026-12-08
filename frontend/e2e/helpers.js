const { expect } = require("@playwright/test");
const { default: AxeBuilder } = require("@axe-core/playwright");

const CONTROL = "http://127.0.0.1:5198";
const STUDENT_PASSWORD = "Student-test-pass-42";

const control = async (path) => (await fetch(CONTROL + path)).json();
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** A separate browser context, so each role has its own cookies. */
async function newPage(browser, testInfo) {
  const { baseURL, viewport, userAgent, isMobile, hasTouch, deviceScaleFactor } = testInfo.project.use;
  const context = await browser.newContext({ baseURL, viewport, userAgent, isMobile, hasTouch, deviceScaleFactor });
  const page = await context.newPage();
  page.on("dialog", (dialog) => dialog.accept());
  return page;
}

/** Registers through the real screens, reading the code from the captured email. */
async function register(page, name = "Test Student") {
  const email = `s${unique()}@example.edu`;
  await page.goto("/login");
  await page.getByRole("button", { name: "Create account" }).first().click();
  await page.getByPlaceholder("Email").fill(email);
  await page.getByRole("button", { name: "Send code" }).click();
  await expect(page.getByPlaceholder("6-digit code")).toBeVisible();
  let code;
  await expect.poll(async () => (code = (await control(`/mail?to=${encodeURIComponent(email)}`)).code)).toBeTruthy();
  await page.getByPlaceholder("6-digit code").fill(code);
  await page.getByPlaceholder("Full name").fill(name);
  await page.getByPlaceholder("Password").fill(STUDENT_PASSWORD);
  await page.locator("form").getByRole("button", { name: "Create account" }).click();
  await page.waitForURL("**/menu");
  return { email, password: STUDENT_PASSWORD, name };
}

async function signInStaff(page, { staffId, password }) {
  await page.goto("/login?role=staff");
  await page.getByPlaceholder("Staff ID").fill(staffId);
  await page.getByPlaceholder("Password").fill(password);
  await page.getByRole("button", { name: "Continue" }).click();
}

/** Adds an item, chooses the last slot of the day and places the order. Returns its code. */
async function placeOrder(page, item = "Plain Dosa") {
  await page.goto("/menu");
  await page.getByRole("button", { name: /Main Counter/ }).first().click();
  await page.getByRole("button", { name: `Add ${item}` }).click();
  await page.getByRole("link", { name: "Review order" }).click();
  await page.getByRole("button", { name: "11:59 PM" }).click();
  await page.getByRole("button", { name: "Place Order" }).click();
  await page.waitForURL("**/orders?placed=1");
  const heading = page.locator("article h2").first();
  await expect(heading).toBeVisible();
  return (await heading.innerText()).replace("#", "").trim();
}

/** No WCAG A/AA violations, and nothing forces the page to scroll sideways. */
async function checkPage(page, label) {
  await page.waitForLoadState("networkidle").catch(() => {});
  await expect(page.locator(".skeletonBlock")).toHaveCount(0);
  const { extra, culprits } = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    return {
      extra: document.documentElement.scrollWidth - width,
      culprits: [...document.querySelectorAll("body *")]
        .filter((el) => el.getBoundingClientRect().right > width + 1)
        .slice(0, 8)
        .map((el) => `${el.tagName.toLowerCase()}.${el.className} ends at ${Math.round(el.getBoundingClientRect().right)}px of ${width}px`),
    };
  });
  expect.soft(extra, `${label}: horizontal overflow; ${culprits.join("; ")}`).toBeLessThanOrEqual(1);
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  const summary = violations.map((v) => `${v.id} (${v.impact}): ${v.nodes.slice(0, 4).map((n) => n.target.join(" ")).join(" | ")}`);
  expect.soft(summary, `${label}: accessibility`).toEqual([]);
}

module.exports = { control, newPage, register, signInStaff, placeOrder, checkPage, unique };
