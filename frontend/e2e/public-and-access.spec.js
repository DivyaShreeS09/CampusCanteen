const { existsSync } = require("node:fs");
const { test, expect } = require("@playwright/test");
const { register, checkPage } = require("./helpers");

test("public pages are accessible and fit the screen", async ({ page }) => {
  await page.goto("/");
  await checkPage(page, "home");

  await page.getByLabel("Search the menu").fill("dosa");
  await page.getByLabel("Search the menu").press("Enter");
  await page.waitForURL("**/menu?q=dosa");
  await checkPage(page, "canteen choice");
  await page.getByRole("button", { name: /Main Counter/ }).click();
  await expect(page.getByRole("heading", { name: "Plain Dosa" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Chicken Biryani" })).toHaveCount(0);
  await checkPage(page, "menu");

  await page.goto("/login");
  await checkPage(page, "sign in");
  await page.goto("/login?role=staff");
  await expect(page.getByRole("button", { name: "Create account" })).toHaveCount(0);
});

test("carts are separate per canteen, survive sign-in and checkout is accessible", async ({ page }) => {
  await page.goto("/menu");
  await page.getByRole("button", { name: /Main Counter/ }).click();
  await page.getByRole("button", { name: "Add Plain Dosa" }).click();
  await page.getByRole("button", { name: "Snack Counter", exact: true }).click();
  await page.getByRole("button", { name: "Add Samosa" }).click();

  await page.goto("/checkout");
  await expect(page.getByText("Samosa")).toBeVisible();
  await expect(page.getByText("Plain Dosa")).toHaveCount(0);
  await page.getByRole("button", { name: "Main Counter cart" }).click();
  await expect(page.getByText("Plain Dosa")).toBeVisible();
  await checkPage(page, "checkout");

  await register(page);
  await page.goto("/checkout");
  await expect(page.getByText("Plain Dosa")).toBeVisible();
  await page.goto("/account");
  await checkPage(page, "account");
});

test("protected pages require the right account and redirects stay on this site", async ({ page }) => {
  for (const path of ["/orders", "/staff/orders", "/admin", "/account"]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/login/);
  }

  const account = await register(page);
  for (const path of ["/staff/orders", "/staff/settings", "/admin"]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/menu$/);
  }
  const response = await page.request.get("/api/staff/orders");
  expect(response.status()).toBe(403);

  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForURL("**/login**");
  await page.goto("/login?next=//evil.example");
  await page.getByPlaceholder("Email").fill(account.email);
  await page.getByPlaceholder("Password").fill(account.password);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page).toHaveURL("http://localhost:3100/menu");
});

test("responses carry security headers and the session cookie is hidden from scripts", async ({ page, context }) => {
  const response = await page.goto("/");
  const headers = response.headers();
  expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["x-powered-by"]).toBeUndefined();

  await register(page);
  const cookie = (await context.cookies()).find((c) => c.name === "sc_session");
  expect(cookie.httpOnly).toBe(true);
  expect(await page.evaluate(() => document.cookie)).not.toContain("sc_session");
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain(cookie.value);
});

test("large source images are delivered resized and compressed", async ({ request }) => {
  test.skip(!existsSync(`${__dirname}/../public/food/chicken-noodles.jpg`), "no menu photographs in this copy");
  for (const name of ["chicken-noodles", "dahi-puri", "masala-channa"]) {
    const url = encodeURIComponent(`/food/${name}.jpg`);
    const response = await request.get(`/_next/image?url=${url}&w=640&q=75`, { headers: { Accept: "image/avif,image/webp,*/*" } });
    expect(response.headers()["content-type"]).toBe("image/avif");
    expect((await response.body()).length, `${name} at 640px`).toBeLessThan(100 * 1024);
  }
});

test("menu items show their photographs and the credits page lists every one", async ({ page }) => {
  await page.goto("/menu");
  await page.getByRole("button", { name: /Main Counter/ }).click();
  const dosa = page.getByRole("img", { name: "Plain Dosa" });
  await expect(dosa).toBeVisible();
  await expect.poll(() => dosa.evaluate((img) => img.complete && img.naturalWidth > 100)).toBe(true);
  // Dishes added by staff during a run have no picture; the seeded ones all do.
  await expect(page.getByRole("img", { name: /^No photograph of (Plain Dosa|Chicken Biryani|Parotta|Tea|Coffee|Lemon Juice)$/ })).toHaveCount(0);

  await page.getByRole("link", { name: "Photo credits" }).click();
  await page.waitForURL("**/credits");
  await expect(page.getByRole("heading", { name: "Photo credits" })).toBeVisible();
  await expect(page.locator("tbody tr")).toHaveCount(19);
  await checkPage(page, "photo credits");
});
