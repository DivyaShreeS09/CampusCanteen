const { test, expect } = require("@playwright/test");
const { checkPage } = require("./helpers");

const clips = (page) => {
  const seen = [];
  page.on("request", (request) => { if (request.url().endsWith(".mp4")) seen.push(request.url().split("/").pop()); });
  return seen;
};
const hero = (page) => page.locator("section.hero");

test("the front page leads with the biryani scene, fetches one clip and can be steered", async ({ page }, testInfo) => {
  const requested = clips(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Order Ahead.");
  await expect(hero(page)).toHaveAttribute("data-scene", "biryani");
  const mobile = testInfo.project.name === "mobile";
  await expect(hero(page)).toHaveAttribute("data-media", mobile ? "still" : "video");
  await page.waitForTimeout(1500);
  // Small screens start with stills; larger ones fetch only the scene on show.
  expect([...new Set(requested)].filter((name) => name !== "biryani.mp4")).toEqual([]);
  if (mobile) expect(requested).toEqual([]);

  await page.getByRole("button", { name: "Show dosa scene" }).click();
  await expect(hero(page)).toHaveAttribute("data-scene", "dosa");
  await expect(page.getByText("Illustrative footage")).toBeVisible();
  await expect(page.getByRole("link", { name: "Order Now" })).toHaveAttribute("href", "/menu");
});

test("reduced motion shows a still picture that does not move on", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  const requested = clips(page);
  await page.goto("/");
  await expect(hero(page)).toHaveAttribute("data-media", "still");
  await expect(page.getByRole("button", { name: "Play background video" })).toBeVisible();
  await page.waitForTimeout(7000);
  await expect(hero(page)).toHaveAttribute("data-scene", "biryani");
  expect(requested).toEqual([]);
  await checkPage(page, "front page with reduced motion");
});

test("ordering still works when no video can be loaded", async ({ page }) => {
  await page.route("**/*.mp4", (route) => route.abort());
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Explore the Menu" })).toBeVisible();
  await page.getByRole("link", { name: "Order Now" }).click();
  await page.waitForURL("**/menu");
});

test("the status panel follows the server and each counter keeps its cart", async ({ page }) => {
  await page.goto("/");
  const panel = page.getByRole("complementary", { name: "Ordering status" });
  await expect(panel.getByRole("status")).toHaveText("Ordering Open");
  await expect(panel.getByLabel("Counter shown in this panel")).toHaveValue("MAIN");

  const add = page.getByRole("button", { name: /^Add / }).first();
  const name = (await add.getAttribute("aria-label")).slice(4);
  await add.click();
  await expect(page.getByRole("link", { name: /^Cart/ })).toContainText("1");

  await panel.getByLabel("Counter shown in this panel").selectOption("SCAS");
  await expect(page.getByRole("link", { name: "Review order" })).toHaveCount(0);
  await panel.getByLabel("Counter shown in this panel").selectOption("MAIN");
  await expect(page.getByRole("button", { name: `Add one more ${name}` })).toBeVisible();
});

test("a closed counter is explained and an unreachable one is not shown as open", async ({ page }) => {
  const closed = { open: false, forced: false, code: "OUTSIDE_HOURS", reason: "Ordering is outside the current ordering windows.", message: null, today: [{ start: "08:00", end: "11:00", label: "" }], current: null, nextOpening: { date: "2030-01-07", time: "08:00", today: false } };
  await page.route("**/api/settings/ordering-status", (route) => route.fulfill({ json: { open: false, canteens: { MAIN: closed, SCAS: closed } } }));
  await page.goto("/");
  const panel = page.getByRole("complementary", { name: "Ordering status" });
  await expect(panel.getByRole("status")).toHaveText("Ordering Closed");
  await expect(panel).toContainText("8:00 AM – 11:00 AM");
  await expect(panel).toContainText("Next opening");
  await expect(page.getByRole("link", { name: "Browse the Menu" })).toBeVisible();
  await checkPage(page, "front page when closed");

  await page.unroute("**/api/settings/ordering-status");
  await page.route("**/api/settings/ordering-status", (route) => route.abort());
  await page.reload();
  await expect(panel.getByRole("status")).toHaveText("Status unavailable");
});

test("menu tags and sold-out marks come from the server's answer", async ({ page }) => {
  let tagged;
  let sold;
  await page.route("**/api/menu?canteen=MAIN", async (route) => {
    const response = await route.fetch();
    const items = await response.json();
    // The disposable database has no sales history, so the answer is amended here.
    // The rules that produce tags are covered by the server's own tests.
    items[0].tag = "BESTSELLER";
    items[1].soldOut = true;
    [tagged, sold] = [items[0].name, items[1].name];
    await route.fulfill({ response, json: items });
  });
  await page.goto("/menu");
  await page.getByRole("button", { name: /Main Counter/ }).first().click();
  const card = (name) => page.locator("article", { has: page.getByRole("heading", { name, exact: true }) });
  await expect(page.locator(".foodTag", { hasText: "Bestseller" })).toHaveCount(1);
  await expect(card(tagged).locator(".foodTag")).toHaveText("Bestseller");
  await expect(card(sold).locator(".foodTag")).toHaveText("Sold out");
  await expect(card(sold).getByRole("button", { name: `Sold out: ${sold}` })).toBeDisabled();
  await checkPage(page, "tagged menu");
});
