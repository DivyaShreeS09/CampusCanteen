const { test, expect } = require("@playwright/test");
const { control, newPage, register, signInStaff, placeOrder, checkPage } = require("./helpers");

test("register, order, approve, pay, prepare, verify pickup, complete", async ({ browser }, testInfo) => {
  const student = await newPage(browser, testInfo);
  const staff = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");

  await register(student, "Asha Kumar");
  const code = await placeOrder(student);
  const card = student.getByTestId(`order-${code}`);
  await expect(card).toContainText("Pending review");
  await checkPage(student, "orders");

  await signInStaff(staff, staffLogin);
  await staff.waitForURL("**/staff/orders");
  await staff.getByTestId(`order-${code}`).click();
  await staff.getByRole("button", { name: "✓ Accept Order" }).click();
  await expect(staff.getByText("Order accepted. The customer can now pay.")).toBeVisible();
  await checkPage(staff, "staff order detail");

  // The student's page updates itself.
  await card.getByRole("link", { name: "Pay Now →" }).click();
  await student.waitForURL("**/pay/**");
  await expect(student.getByRole("heading", { name: "Complete Payment" }).first()).toBeVisible();
  await checkPage(student, "payment");
  await student.getByRole("button", { name: /^Pay ₹/ }).click();
  await expect(student.getByText(/Payment verified ✓/)).toBeVisible();

  await student.getByRole("link", { name: "View receipt" }).click();
  await expect(student.getByRole("rowheader", { name: "Transaction ID" })).toBeVisible();
  await checkPage(student, "receipt");

  await student.goto("/orders");
  const pin = (await student.getByTestId(`order-${code}`).getByTestId("pickup-pin").innerText()).trim();
  expect(pin).toMatch(/^\d{6}$/);

  await staff.getByRole("button", { name: "Start Preparing" }).click();
  await staff.getByRole("button", { name: "✓ Mark as Ready" }).click();
  await expect(student.getByTestId(`order-${code}`)).toContainText("Ready for pickup");

  // A wrong PIN is refused, the right one is accepted.
  const wrong = pin === "000000" ? "111111" : "000000";
  await staff.getByLabel("Customer's 6-digit pickup PIN").fill(wrong);
  await staff.getByRole("button", { name: "Verify pickup" }).click();
  await expect(staff.getByText("That PIN does not match this order.")).toBeVisible();
  await staff.getByLabel("Customer's 6-digit pickup PIN").fill(pin);
  await staff.getByRole("button", { name: "Verify pickup" }).click();
  await expect(staff.getByText("PIN verified. Hand over the food.")).toBeVisible();

  await student.getByTestId(`order-${code}`).getByRole("button", { name: "✓ Confirm Pickup" }).click();
  await expect(student.getByTestId(`order-${code}`)).toHaveCount(0);
  await student.getByRole("button", { name: "History" }).click();
  await expect(student.getByTestId(`order-${code}`)).toContainText("Completed");

  await staff.goto("/staff/orders");
  await staff.getByRole("button", { name: "History", exact: true }).click();
  await expect(staff.getByTestId(`order-${code}`)).toContainText("Completed");
});

test("rejection and student cancellation reach the other side", async ({ browser }, testInfo) => {
  const student = await newPage(browser, testInfo);
  const staff = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");

  await register(student);
  const cancelled = await placeOrder(student, "Tea");
  await student.getByTestId(`order-${cancelled}`).getByRole("button", { name: "Cancel order" }).click();
  await expect(student.getByTestId(`order-${cancelled}`)).toHaveCount(0);

  const rejected = await placeOrder(student, "Coffee");
  await signInStaff(staff, staffLogin);
  await staff.waitForURL("**/staff/orders");
  await expect(staff.getByTestId(`order-${cancelled}`)).toHaveCount(0);
  await staff.getByTestId(`order-${rejected}`).click();
  await staff.getByLabel(/Reason shown to the customer/).fill("Out of coffee today");
  await staff.getByRole("button", { name: "✕ Reject Order" }).click();
  await expect(staff.getByText("Order rejected.").first()).toBeVisible();

  await student.reload();
  await student.getByRole("button", { name: "History" }).click();
  await expect(student.getByTestId(`order-${rejected}`)).toContainText("Out of coffee today");
});

test("a dropped connection while ordering does not create a duplicate", async ({ browser }, testInfo) => {
  const student = await newPage(browser, testInfo);
  await register(student);
  await student.goto("/menu");
  await student.getByRole("button", { name: /Main Counter/ }).first().click();
  await student.getByRole("button", { name: "Add Poori" }).click();
  await student.getByRole("link", { name: "Review order" }).click();
  await student.getByRole("button", { name: "11:59 PM" }).click();

  // The server receives the order but the reply never arrives.
  let dropped = false;
  await student.route("**/api/orders", async (route) => {
    if (route.request().method() !== "POST" || dropped) return route.continue();
    dropped = true;
    await route.fetch();
    await route.abort("connectionreset");
  });
  await student.getByRole("button", { name: "Place Order" }).click();
  await expect(student.getByText(/will not create a duplicate/)).toBeVisible();
  await student.getByRole("button", { name: "Place Order" }).click();
  await student.waitForURL("**/orders?placed=1");
  await expect(student.locator("article")).toHaveCount(1);
});

// Razorpay itself is not contacted: a stand-in script records what the page hands to
// Checkout. This checks the wiring and the countdown, not a Razorpay payment.
test("the countdown follows the server's clock and Checkout receives its order, amount and deadline", async ({ browser }, testInfo) => {
  const student = await newPage(browser, testInfo);
  const staff = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");

  await register(student);
  const code = await placeOrder(student, "Tea");
  await signInStaff(staff, staffLogin);
  await staff.waitForURL("**/staff/orders");
  await staff.getByTestId(`order-${code}`).click();
  await staff.getByRole("button", { name: "✓ Accept Order" }).click();
  await expect(staff.getByText("Order accepted. The customer can now pay.")).toBeVisible();

  await student.addInitScript(() => {
    const real = Date.now;
    Date.now = () => real() + 3600000; // a device clock one hour fast
  });
  await student.route("**/api/pay/orders/*/start", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), keyId: "stand-in-key" } });
  });
  await student.route("https://checkout.razorpay.com/v1/checkout.js", (route) => route.fulfill({
    contentType: "text/javascript",
    body: "window.Razorpay = function (options) { window.checkoutOptions = options; this.on = () => {}; this.open = () => {}; };",
  }));
  await student.goto("/orders");
  await student.getByTestId(`order-${code}`).getByRole("link", { name: "Pay Now →" }).click();
  await expect(student.getByRole("timer")).toHaveText(/^(5:00|4:[0-5][0-9])$/);
  // It has to count down, not only start at the right value.
  const first = await student.getByRole("timer").innerText();
  await expect.poll(() => student.getByRole("timer").innerText(), { timeout: 8000 }).not.toBe(first);
  await expect(student.getByRole("timer")).toHaveText(/^(4:[0-5][0-9])$/);

  await student.getByRole("button", { name: /^Pay ₹/ }).click();
  await student.waitForFunction(() => window.checkoutOptions);
  const options = await student.evaluate(() => {
    const { key, order_id, amount, currency, timeout } = window.checkoutOptions;
    return { key, order_id, amount, currency, timeout };
  });
  expect(options).toMatchObject({ key: "stand-in-key", amount: 1200, currency: "INR" });
  expect(options.order_id).toMatch(/^order_/);
  expect(options.timeout).toBeGreaterThan(200);
  expect(options.timeout).toBeLessThanOrEqual(300);

  // Closing Checkout without paying leaves the order unpaid and payable.
  await student.evaluate(() => window.checkoutOptions.modal.ondismiss());
  await expect(student.getByRole("button", { name: /^Pay ₹/ })).toBeEnabled();
  await expect(student.getByRole("heading", { name: "Complete Payment" }).first()).toBeVisible();
});

test("when the five minutes run out, the page says so and stops offering payment", async ({ browser }, testInfo) => {
  const student = await newPage(browser, testInfo);
  const staff = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");

  await register(student);
  const code = await placeOrder(student, "Tea");
  await signInStaff(staff, staffLogin);
  await staff.waitForURL("**/staff/orders");
  await staff.getByTestId(`order-${code}`).click();
  await staff.getByRole("button", { name: "✓ Accept Order" }).click();
  await expect(staff.getByText("Order accepted. The customer can now pay.")).toBeVisible();

  await student.clock.install({ time: new Date() });
  await student.goto("/orders");
  await student.getByTestId(`order-${code}`).getByRole("link", { name: "Pay Now →" }).click();
  await expect(student.getByRole("timer")).toBeVisible();
  await expect(student.getByRole("button", { name: /^Pay ₹/ })).toBeEnabled();

  await student.clock.fastForward("05:05");
  await expect(student.getByRole("heading", { name: "Payment Window Closed" }).first()).toBeVisible();
  await expect(student.getByRole("timer")).toHaveCount(0);
  await expect(student.getByRole("button", { name: /^Pay ₹/ })).toHaveCount(0);
  await expect(student.getByRole("link", { name: "Order again" })).toBeVisible();
});

test("when Razorpay cannot confirm a payment yet, the customer is told so and is not asked to pay again", async ({ browser }, testInfo) => {
  const student = await newPage(browser, testInfo);
  const staff = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");
  await register(student, "Meena Subramanian");
  const code = await placeOrder(student, "Tea");
  await signInStaff(staff, staffLogin);
  await staff.waitForURL("**/staff/orders");
  await staff.getByTestId(`order-${code}`).click();
  await staff.getByRole("button", { name: "✓ Accept Order" }).click();
  await expect(staff.getByText("Order accepted. The customer can now pay.")).toBeVisible();

  await student.goto("/orders");
  await student.getByTestId(`order-${code}`).getByRole("link", { name: "Pay Now →" }).click();
  await expect(student.getByRole("button", { name: /^Pay ₹/ })).toBeVisible();

  try {
    // Razorpay refuses to show the payment, and the money is only authorised so far.
    await control("/gateway?deny=1");
    await student.route("**/mock-pay", (route) => route.continue({ postData: JSON.stringify({ hold: true }) }));
    await student.getByRole("button", { name: /^Pay ₹/ }).click();
    await expect(student.getByText(/confirming it with Razorpay/)).toBeVisible();
    await expect(student.getByRole("button", { name: /^Pay ₹/ })).toHaveCount(0);
    await expect(student.getByText(/Payment verified ✓/)).toHaveCount(0);
    await checkPage(student, "payment being confirmed");

    // Closing and reopening the page keeps the message; the order list does not offer to pay either.
    await student.reload();
    await expect(student.getByText(/confirming it with Razorpay/)).toBeVisible();
    await expect(student.getByRole("button", { name: /^Pay ₹/ })).toHaveCount(0);
    await student.goto("/orders");
    await expect(student.getByTestId(`order-${code}`).getByRole("link", { name: "Pay Now →" })).toHaveCount(0);
    await expect(student.getByTestId(`order-${code}`)).toContainText("Confirming your payment");

    // The bank settles it. The lookup is still refused, yet the next check confirms it from the gateway order.
    await control("/gateway?capture=1");
    await student.getByTestId(`order-${code}`).getByRole("link", { name: /Confirming your payment/ }).click();
    await expect(student.getByText(/Payment verified ✓/)).toBeVisible({ timeout: 40000 });
    await expect(staff.getByRole("button", { name: "Start Preparing" })).toBeVisible({ timeout: 40000 });
  } finally {
    await control("/gateway?deny=0");
  }
});
