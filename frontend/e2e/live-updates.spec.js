const { test, expect } = require("@playwright/test");
const { control, newPage, register, signInStaff, placeOrder, checkPage, unique } = require("./helpers");

/** Counts requests for the student's order list or the staff's changes. */
function counting(page, pattern) {
  const seen = [];
  page.on("request", (request) => { if (pattern.test(request.url())) seen.push(Date.now()); });
  return seen;
}

const streamOpened = (page) => page.waitForResponse((r) => r.url().endsWith("/api/events") && r.status() === 200);

async function decide(staff, code, button) {
  await staff.getByTestId(`order-${code}`).click();
  await staff.getByRole("button", { name: button }).click();
}

test("updates are pushed through the site's proxy, and idle pages stop asking", async ({ browser }, testInfo) => {
  const student = await newPage(browser, testInfo);
  const staff = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");

  await signInStaff(staff, staffLogin);
  const counterStream = streamOpened(staff);
  await staff.waitForURL("**/staff/orders");
  await counterStream;

  await register(student);
  const studentStream = streamOpened(student);
  let placedAt = Date.now();
  const code = await placeOrder(student, "Tea");
  await studentStream;

  // The new order reaches the open counter screen without anyone refreshing.
  await expect(staff.getByTestId(`order-${code}`)).toBeVisible({ timeout: 5000 });
  testInfo.annotations.push({ type: "new order on staff screen (ms, includes ordering)", description: String(Date.now() - placedAt) });

  // While connected and nothing happens, the student's page stays quiet.
  const polls = counting(student, /\/api\/orders\/my\?scope=active/);
  await student.waitForTimeout(3000);
  polls.length = 0;
  await student.waitForTimeout(16000);
  expect(polls.length, "no 7-second polling while live updates are connected").toBe(0);

  await staff.getByTestId(`order-${code}`).click();
  const acceptedAt = Date.now();
  await staff.getByRole("button", { name: "✓ Accept Order" }).click();
  await expect(student.getByTestId(`order-${code}`)).toContainText("Awaiting payment", { timeout: 4000 });
  testInfo.annotations.push({ type: "decision to student screen (ms)", description: String(Date.now() - acceptedAt) });

  // Once every order is finished the page makes no further requests at all.
  await student.getByTestId(`order-${code}`).getByRole("button", { name: "Cancel order" }).click();
  await expect(student.getByTestId(`order-${code}`)).toHaveCount(0);
  await student.waitForTimeout(2000);
  const after = counting(student, /\/api\//);
  await student.waitForTimeout(12000);
  expect(after.length, "nothing to track, so nothing is requested").toBe(0);
});

test("if live updates are blocked, polling still delivers changes", async ({ browser }, testInfo) => {
  const student = await newPage(browser, testInfo);
  const staff = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");

  await register(student);
  await student.route("**/api/events", (route) => route.abort());
  const code = await placeOrder(student, "Coffee");
  await signInStaff(staff, staffLogin);
  await staff.waitForURL("**/staff/orders");
  await decide(staff, code, "✓ Accept Order");
  await expect(student.getByTestId(`order-${code}`)).toContainText("Awaiting payment", { timeout: 15000 });
  await expect(student.getByTestId("freshness")).toContainText("Live updates are disconnected", { timeout: 15000 });
});

test("students and staff are told when a screen may be out of date", async ({ browser }, testInfo) => {
  const student = await newPage(browser, testInfo);
  const staff = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");

  await register(student);
  const stream = streamOpened(student);
  const code = await placeOrder(student, "Coffee");
  await stream;
  await signInStaff(staff, staffLogin);
  await staff.waitForURL("**/staff/orders");
  await expect(staff.getByTestId(`order-${code}`)).toBeVisible();
  const warning = (page) => page.getByTestId("freshness");
  await expect(warning(student)).toHaveCount(0);
  await expect(warning(staff)).toHaveCount(0);

  // No network: said at once, on both sides, and withdrawn on return.
  for (const page of [student, staff]) {
    await page.context().setOffline(true);
    await expect(warning(page)).toContainText("You are offline", { timeout: 5000 });
    await expect(warning(page)).toContainText("Last updated");
    await expect(warning(page)).toBeInViewport();
  }
  await checkPage(staff, "offline staff list");
  for (const page of [student, staff]) {
    await page.context().setOffline(false);
    await expect(warning(page)).toHaveCount(0);
  }

  // The server pushes a change but refuses every read of it: the old status must not pass as current.
  const refuse = (route) => route.fulfill({ status: 503, headers: { "Retry-After": "1" }, json: { message: "The server is busy.", code: "OVERLOADED" } });
  await student.route("**/api/orders/my?scope=active**", refuse);
  await decide(staff, code, "✓ Accept Order");
  await expect(warning(student)).toContainText("Your order status may be out of date", { timeout: 15000 });
  await checkPage(student, "stale order screen");
  await student.unroute("**/api/orders/my?scope=active**", refuse);
  // The page also retries by itself, and on a slow machine it can recover just before this click,
  // which removes the button. A click that fails while the warning is still up is a real failure.
  await warning(student).getByRole("button", { name: "Retry now" }).click({ timeout: 5000 }).catch(async (error) => {
    if (await warning(student).count()) throw error;
  });
  await expect(student.getByTestId(`order-${code}`)).toContainText("Awaiting payment");
  await expect(warning(student)).toHaveCount(0);

  // The payment page and the staff's single-order screen.
  await student.getByTestId(`order-${code}`).getByRole("link", { name: /Pay Now/ }).click();
  await expect(student.getByRole("button", { name: /^Pay ₹/ })).toBeVisible();
  for (const page of [student, staff]) {
    await page.context().setOffline(true);
    await expect(warning(page)).toContainText("may be out of date", { timeout: 5000 });
    await page.context().setOffline(false);
    await expect(warning(page)).toHaveCount(0, { timeout: 15000 });
  }
});

test("a failed first load is not shown as having no orders", async ({ browser }, testInfo) => {
  const student = await newPage(browser, testInfo);
  await register(student);
  await student.route("**/api/orders/my?scope=active**", (route) => route.abort());
  await student.goto("/orders");
  await expect(student.getByTestId("freshness")).toContainText("Nothing has been loaded yet", { timeout: 15000 });
  await expect(student.getByRole("heading", { name: "No active orders" })).toHaveCount(0);
});

test("a pushed change whose first refresh is refused still appears within seconds", async ({ browser }, testInfo) => {
  const student = await newPage(browser, testInfo);
  const staff = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");

  await register(student);
  const stream = streamOpened(student);
  const code = await placeOrder(student, "Coffee");
  await stream;
  await signInStaff(staff, staffLogin);
  await staff.waitForURL("**/staff/orders");
  await student.waitForTimeout(1500);

  // The server is busy exactly when the page tries to read the change.
  let refused = 0;
  await student.route("**/api/orders/my?scope=active**", (route) => {
    if (route.request().headers()["x-refresh"] && !refused) {
      refused += 1;
      return route.fulfill({ status: 503, headers: { "Retry-After": "1" }, json: { message: "Busy", code: "OVERLOADED" } });
    }
    return route.continue();
  });
  await decide(staff, code, "✓ Accept Order");
  // A connected page otherwise polls only once a minute.
  await expect(student.getByTestId(`order-${code}`)).toContainText("Awaiting payment", { timeout: 15000 });
  expect(refused).toBe(1);
});

test("a code can be requested again only after a visible cooldown", async ({ page }) => {
  const email = `s${unique()}@example.edu`;
  await page.goto("/login");
  await page.getByRole("button", { name: "Create account" }).first().click();
  await page.getByPlaceholder("Email").fill(email);
  await page.getByRole("button", { name: "Send code" }).click();
  await expect(page.getByRole("button", { name: /^Resend code in \d+ s$/ })).toBeDisabled();
  await checkPage(page, "verification step");

  // Starting again within the minute explains the wait instead of failing.
  await page.getByRole("button", { name: "Create account" }).first().click();
  await page.getByPlaceholder("Email").fill(email);
  await page.getByRole("button", { name: "Send code" }).click();
  await expect(page.getByText("An email was just sent.")).toBeVisible();
  await expect(page.getByPlaceholder("6-digit code")).toBeVisible();
});
