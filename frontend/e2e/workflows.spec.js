const { test, expect } = require("@playwright/test");
const { control, newPage, register, signInStaff, placeOrder, checkPage, unique } = require("./helpers");

async function createStaff(admin, staffId) {
  await admin.getByLabel("Staff ID").fill(staffId);
  await admin.getByLabel("Full name").fill("Counter Three");
  await admin.getByRole("button", { name: "Create account" }).click();
  const temporary = (await admin.getByTestId("temporary-password").innerText()).trim();
  await admin.getByRole("button", { name: "I have noted it" }).click();
  return temporary;
}

async function changePassword(page, current, next) {
  await page.getByLabel("Current password").fill(current);
  await page.getByLabel(/^New password/).fill(next);
  await page.getByLabel("Repeat new password").fill(next);
  await page.getByRole("button", { name: "Update password" }).click();
}

test("a student who forgot their password recovers the account by email", async ({ browser }, testInfo) => {
  const first = await newPage(browser, testInfo);
  const { email, password } = await register(first);

  const page = await newPage(browser, testInfo);
  await page.goto("/login");
  await page.getByRole("button", { name: "Forgot password?" }).click();
  await page.getByPlaceholder("Email").fill(email);
  await page.getByRole("button", { name: "Send reset code" }).click();
  await expect(page.getByPlaceholder("6-digit code")).toBeVisible();
  let code;
  await expect.poll(async () => (code = (await control(`/mail?to=${encodeURIComponent(email)}`)).code)).toBeTruthy();
  await page.getByPlaceholder("6-digit code").fill(code);
  await page.getByPlaceholder("New password").fill("Recovered-pass-77");
  await page.getByRole("button", { name: "Update password" }).click();
  await expect(page.getByText("Password updated. Please sign in.")).toBeVisible();

  await page.getByPlaceholder("Password").fill(password);
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Invalid credentials.")).toBeVisible();
  await page.getByPlaceholder("Password").fill("Recovered-pass-77");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.waitForURL("**/menu");

  // The device that was already signed in has been signed out.
  await first.goto("/orders");
  await first.waitForURL("**/login**");
});

test("staff change their own password; an administrator can reset it; both are audited", async ({ browser }, testInfo) => {
  const admin = await newPage(browser, testInfo);
  const desk = await newPage(browser, testInfo);
  const other = await newPage(browser, testInfo);
  const { admin: adminLogin } = await control("/fixtures");
  const staffId = `E2E${unique().slice(-8).toUpperCase()}`;

  await signInStaff(admin, adminLogin);
  await admin.waitForURL("**/admin");
  const temporary = await createStaff(admin, staffId);

  await signInStaff(desk, { staffId, password: temporary });
  await desk.waitForURL("**/account");
  await changePassword(desk, temporary, "First-own-secret-1");
  await desk.waitForURL("**/staff/orders");
  await signInStaff(other, { staffId, password: "First-own-secret-1" });
  await other.waitForURL("**/staff/orders");

  // Whenever they like, from their own account page.
  await desk.getByTitle("Account settings").click();
  await changePassword(desk, "not-my-password-1", "Second-own-secret-2");
  await expect(desk.getByText("Your current password is not correct.")).toBeVisible();
  await changePassword(desk, "First-own-secret-1", "Second-own-secret-2");
  await expect(desk.getByText("Password updated. Other devices have been signed out.")).toBeVisible();
  await checkPage(desk, "account");
  await other.reload();
  await other.waitForURL("**/login**");

  await admin.getByRole("button", { name: `Reset password for ${staffId}` }).click();
  const reissued = (await admin.getByTestId("temporary-password").innerText()).trim();
  await admin.getByRole("button", { name: "I have noted it" }).click();
  await desk.reload();
  await expect(desk.getByText("Please sign in to manage your account.")).toBeVisible();
  await signInStaff(desk, { staffId, password: "Second-own-secret-2" });
  await expect(desk.getByText("Invalid credentials.")).toBeVisible();
  await signInStaff(desk, { staffId, password: reissued });
  await desk.waitForURL("**/account");

  await admin.getByRole("button", { name: "↻ Refresh log" }).click();
  const log = admin.getByRole("region", { name: "Audit log" });
  await expect(log).toContainText("auth.password_changed");
  await expect(log).toContainText(staffId);
  await admin.getByRole("button", { name: "Reconcile now" }).click();
  await expect(admin.getByText(/Checked \d+ orders/)).toBeVisible();
});

test("each canteen opens and closes without affecting the other", async ({ browser }, testInfo) => {
  const staff = await newPage(browser, testInfo);
  const student = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");
  await signInStaff(staff, staffLogin);
  await staff.waitForURL("**/staff/orders");
  await register(student);
  await student.getByRole("button", { name: /Main Counter/ }).first().click();

  const set = async (canteen, mode) => {
    const button = staff.getByRole("group", { name: `${canteen} ordering mode` }).getByRole("button", { name: mode });
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
  };
  const shows = async (canteen, state) => {
    await student.reload();
    await student.getByRole("button", { name: canteen, exact: true }).click();
    await expect(student.getByText(`Ordering is ${state}`)).toBeVisible();
  };

  try {
    await set("Main Counter", "Closed");
    await shows("Main Counter", "temporarily paused");
    await shows("Snack Counter", "open");
    await set("Main Counter", "Auto");
    await set("Snack Counter", "Closed");
    await shows("Snack Counter", "temporarily paused");
    await shows("Main Counter", "open");
  } finally {
    await set("Main Counter", "Auto");
    await set("Snack Counter", "Auto");
  }
});

test("history lists a student's orders newest first, across pages", async ({ browser }, testInfo) => {
  const student = await newPage(browser, testInfo);
  await register(student);

  // More finished orders than one page holds, made through the same API the screens use.
  const api = student.context().request;
  const { csrfToken } = await (await api.get("/api/auth/me")).json();
  const menu = await (await api.get("/api/menu?canteen=MAIN")).json();
  const slots = await (await api.get("/api/slots?canteen=MAIN")).json();
  const codes = [];
  for (let i = 0; i < 23; i++) {
    const placed = await api.post("/api/orders", {
      headers: { "X-CSRF-Token": csrfToken, "Idempotency-Key": crypto.randomUUID() },
      data: { canteen: "MAIN", slotId: slots.at(-1)._id, items: [{ menuItemId: menu[0]._id, quantity: 1 }] },
    });
    expect(placed.status()).toBe(201);
    const order = await placed.json();
    codes.push(order.code);
    expect((await api.post(`/api/orders/${order._id}/cancel`, { headers: { "X-CSRF-Token": csrfToken } })).ok()).toBe(true);
  }

  await student.goto("/orders");
  await student.getByRole("button", { name: "History" }).click();
  const shown = () => student.locator("article h2").allInnerTexts().then((all) => all.map((t) => t.replace("#", "").trim()));
  const newestFirst = [...codes].reverse();
  await expect.poll(shown).toEqual(newestFirst.slice(0, 20));
  await student.getByRole("button", { name: "Load older orders" }).click();
  await expect.poll(shown).toEqual(newestFirst);
  await checkPage(student, "history");
});

test("staff cancel a paid order and refund it, and the student sees both", async ({ browser }, testInfo) => {
  const student = await newPage(browser, testInfo);
  const staff = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");

  await register(student);
  const code = await placeOrder(student, "Tea");
  await signInStaff(staff, staffLogin);
  await staff.waitForURL("**/staff/orders");
  await staff.getByTestId(`order-${code}`).click();
  await staff.getByRole("button", { name: "✓ Accept Order" }).click();

  await student.getByTestId(`order-${code}`).getByRole("link", { name: "Pay Now →" }).click();
  await student.getByRole("button", { name: /^Pay ₹/ }).click();
  await expect(student.getByText(/Payment verified ✓/)).toBeVisible();

  await staff.getByRole("button", { name: "Cancel order" }).click();
  await staff.getByLabel("Reason (shown to the customer)").fill("Kettle is broken");
  await staff.getByRole("button", { name: "Cancel this order" }).click();
  await staff.getByRole("button", { name: /^Refund ₹/ }).click();
  await staff.getByRole("button", { name: "Issue refund" }).click();
  await expect(staff.getByText("Refund completed.")).toBeVisible();

  await student.goto("/orders");
  await student.getByRole("button", { name: "History" }).click();
  await expect(student.getByTestId(`order-${code}`)).toContainText("Your payment has been refunded.");
});

test("staff add, price, stock and archive a menu item, and search finds its order", async ({ browser }, testInfo) => {
  const staff = await newPage(browser, testInfo);
  const student = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");
  const name = `Idli ${unique().slice(-5)}`;

  await signInStaff(staff, staffLogin);
  await staff.waitForURL("**/staff/orders");
  await staff.goto("/menu");
  await staff.getByRole("button", { name: "+ Add Item" }).click();
  await staff.getByLabel("Item name").fill(name);
  await staff.getByLabel("Price (₹)").fill("25");
  await staff.getByRole("radio", { name: "Veg", exact: true }).check();
  await staff.getByRole("button", { name: "Add Item", exact: true }).click();
  const card = staff.locator("article", { hasText: name });
  await expect(card).toContainText("₹25");

  await card.getByRole("button", { name: "Edit" }).click();
  await staff.getByLabel("Price (₹)").fill("30");
  await staff.getByRole("button", { name: "Save Changes" }).click();
  await expect(card).toContainText("₹30");

  staff.removeAllListeners("dialog");
  staff.once("dialog", (dialog) => dialog.accept("1")); // one portion left
  await card.getByRole("button", { name: /^Main Counter stock/ }).click();
  await expect(card.getByRole("button", { name: "Main Counter stock: 1" })).toBeVisible();

  await register(student);
  const code = await placeOrder(student, name);
  await student.goto("/menu");
  await expect(student.locator("article", { hasText: name })).toContainText("Sold out");

  await staff.goto("/staff/orders");
  await staff.getByLabel("Order code or customer name").fill(code);
  await staff.getByRole("button", { name: "Search" }).click();
  await expect(staff.getByTestId(/^order-/)).toHaveCount(1);
  await expect(staff.getByTestId(`order-${code}`)).toBeVisible();

  staff.on("dialog", (dialog) => dialog.accept());
  await staff.goto("/menu");
  await card.getByRole("button", { name: "Archive" }).click();
  await expect(card).toHaveCount(0);
  await student.reload();
  await expect(student.getByRole("heading", { name: "Plain Dosa" })).toBeVisible();
  await expect(student.getByRole("heading", { name })).toHaveCount(0);
  await staff.getByRole("button", { name: "Show archived" }).click();
  await card.getByRole("button", { name: "Restore" }).click();
  await expect(card).toHaveCount(0);
});

test("an administrator changes a staff member's canteen and signs them out everywhere", async ({ browser }, testInfo) => {
  const admin = await newPage(browser, testInfo);
  const member = await newPage(browser, testInfo);
  const { admin: adminLogin } = await control("/fixtures");
  const staffId = `E2E${unique().slice(-8).toUpperCase()}`;

  await signInStaff(admin, adminLogin);
  await admin.waitForURL("**/admin");
  const temporary = await createStaff(admin, staffId);
  await signInStaff(member, { staffId, password: temporary });
  await member.waitForURL("**/account");
  await changePassword(member, temporary, "Own-secret-word-5");
  await member.waitForURL("**/staff/orders");
  await expect(member.getByText("Live orders for Main Counter.")).toBeVisible();

  await admin.getByRole("button", { name: `Edit ${staffId}` }).click();
  const dialog = admin.getByRole("dialog");
  await dialog.getByLabel("Snack Counter").check();
  await dialog.getByLabel("Main Counter").uncheck();
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(admin.getByText("Saved. That person has been signed out.")).toBeVisible();
  await member.reload();
  await member.waitForURL("**/login**");
  await signInStaff(member, { staffId, password: "Own-secret-word-5" });
  await member.waitForURL("**/staff/orders");
  await expect(member.getByText("Live orders for Snack Counter.")).toBeVisible();

  await admin.reload();
  await admin.getByRole("button", { name: `Sign out ${staffId} everywhere` }).click();
  await expect(admin.getByText("Signed out everywhere.")).toBeVisible();
  await member.reload();
  await member.waitForURL("**/login**");
});

test("menu categories are suggested, can be corrected, and survive a reload", async ({ browser }, testInfo) => {
  const staff = await newPage(browser, testInfo);
  const customer = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");
  const name = `Cold Coffee ${unique().slice(-5)}`;
  const category = staff.getByLabel("Menu category");
  const card = staff.locator("article", { hasText: name });
  const section = (title) => customer.locator("section.menuSection", { has: customer.getByRole("heading", { level: 2, name: title }) });
  const onCustomerMenu = async (title) => {
    await customer.goto("/menu");
    await expect(section(title).getByRole("heading", { name })).toBeVisible();
  };

  await signInStaff(staff, staffLogin);
  await staff.waitForURL("**/staff/orders");
  await staff.goto("/menu");
  await staff.getByRole("button", { name: "+ Add Item" }).click();
  await staff.getByLabel("Item name").fill(name);
  await expect(category.locator("option:checked")).toHaveText("Automatic — Beverages");
  await staff.getByLabel("Price (₹)").fill("40");
  await staff.getByRole("radio", { name: "Veg", exact: true }).check();
  await staff.getByRole("button", { name: "Add Item", exact: true }).click();
  await expect(card).toContainText("Veg · Beverages (automatic)");

  await customer.goto("/menu");
  await customer.getByRole("button", { name: /Main Counter/ }).first().click();
  await onCustomerMenu("Beverages");
  await expect(customer.getByRole("heading", { level: 2, name: "More" })).toHaveCount(0);

  // Editing an item saves the chosen category and keeps it after a reload.
  await card.getByRole("button", { name: "Edit" }).click();
  await category.selectOption({ label: "Desserts" });
  await checkPage(staff, "edit item dialog");
  await staff.getByRole("button", { name: "Save Changes" }).click();
  await expect(staff.getByRole("dialog")).toHaveCount(0);
  await staff.reload();
  await expect(card).toContainText("Veg · Desserts");
  await onCustomerMenu("Desserts");

  await card.getByRole("button", { name: "Edit" }).click();
  await expect(category).toHaveValue("desserts");
  await category.selectOption("");
  await staff.getByRole("button", { name: "Save Changes" }).click();
  await expect(card).toContainText("Beverages (automatic)");
  await card.getByRole("button", { name: "Archive" }).click();
  await expect(card).toHaveCount(0);
});
