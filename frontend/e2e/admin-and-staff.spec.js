const { test, expect } = require("@playwright/test");
const { control, newPage, register, signInStaff, checkPage, unique } = require("./helpers");

test("admin provisions staff, who must change the temporary password; disabling signs them out", async ({ browser }, testInfo) => {
  const admin = await newPage(browser, testInfo);
  const member = await newPage(browser, testInfo);
  const { admin: adminLogin } = await control("/fixtures");
  const staffId = `E2E${unique().slice(-8).toUpperCase()}`;

  await signInStaff(admin, adminLogin);
  await admin.waitForURL("**/admin");
  await admin.getByLabel("Staff ID").fill(staffId);
  await admin.getByLabel("Full name").fill("Counter Two");
  await admin.getByRole("button", { name: "Create account" }).click();
  const temporary = (await admin.getByTestId("temporary-password").innerText()).trim();
  await admin.getByRole("button", { name: "I have noted it" }).click();
  await expect(admin.getByRole("rowheader", { name: staffId })).toBeVisible();
  await checkPage(admin, "admin");

  await signInStaff(member, { staffId, password: temporary });
  await member.waitForURL("**/account");
  await member.goto("/staff/orders");
  await member.waitForURL("**/account"); // nothing else opens until it is changed
  await member.getByLabel("Current password").fill(temporary);
  await member.getByLabel(/^New password/).fill("Counter-two-secret-9");
  await member.getByLabel("Repeat new password").fill("Counter-two-secret-9");
  await member.getByRole("button", { name: "Update password" }).click();
  await member.waitForURL("**/staff/orders");

  await member.goto("/admin"); // staff are not administrators
  await member.waitForURL("**/staff/orders");

  await admin.getByRole("button", { name: `Disable ${staffId}` }).click();
  await expect(admin.getByText("Account disabled.")).toBeVisible();
  await member.reload();
  await member.waitForURL("**/login**");
});

test("staff switches, menu availability and schedule changes reach students", async ({ browser }, testInfo) => {
  const staff = await newPage(browser, testInfo);
  const student = await newPage(browser, testInfo);
  const { staff: staffLogin } = await control("/fixtures");

  await signInStaff(staff, staffLogin);
  await staff.waitForURL("**/staff/orders");
  await checkPage(staff, "staff dashboard");
  const main = staff.getByRole("group", { name: "Main Counter ordering mode" });
  await main.getByRole("button", { name: "Closed" }).click();
  await expect(main.getByRole("button", { name: "Closed" })).toHaveAttribute("aria-pressed", "true");

  await register(student);
  await student.getByRole("button", { name: /Main Counter/ }).first().click();
  await expect(student.getByText("Ordering is temporarily paused")).toBeVisible();

  await main.getByRole("button", { name: "Auto" }).click();
  await expect(main.getByRole("button", { name: "Auto" })).toHaveAttribute("aria-pressed", "true");
  await student.reload();
  await expect(student.getByText("Ordering is open")).toBeVisible(); // global switch is OPEN in this stack

  await staff.getByRole("button", { name: "Show demand" }).click();
  await expect(staff.getByRole("heading", { name: "Today's demand by pickup slot" })).toBeVisible();

  await staff.goto("/menu");
  const parotta = staff.locator("article", { hasText: "Parotta" });
  await parotta.getByRole("button", { name: "Main Counter: ON" }).click();
  await expect(parotta.getByRole("button", { name: "Main Counter: OFF" })).toBeVisible();
  await checkPage(staff, "menu manager");
  await student.reload();
  await expect(student.getByRole("heading", { name: "Plain Dosa" })).toBeVisible();
  await expect(student.getByRole("heading", { name: "Parotta" })).toHaveCount(0);
  await parotta.getByRole("button", { name: "Main Counter: OFF" }).click();
  await expect(parotta.getByRole("button", { name: "Main Counter: ON" })).toBeVisible();

  await staff.goto("/staff/settings");
  await expect(staff.getByRole("heading", { name: "Pickup slots" })).toBeVisible();
  const time = testInfo.project.name === "mobile" ? "23:46" : "23:44";
  const label = testInfo.project.name === "mobile" ? "11:46 PM" : "11:44 PM";
  await staff.getByLabel("Time (IST)").fill(time);
  await staff.getByRole("button", { name: "Add slot" }).click();
  await expect(staff.getByRole("rowheader", { name: label })).toBeVisible();
  await staff.getByRole("button", { name: `Delete ${label} All counters` }).click();
  await expect(staff.getByRole("rowheader", { name: label })).toHaveCount(0);

  await staff.getByLabel("Holiday date").fill("2031-01-26");
  await staff.getByLabel("Holiday reason").fill("Republic Day");
  await staff.locator("form", { has: staff.getByLabel("Holiday date") }).getByRole("button", { name: "Add" }).click();
  await expect(staff.getByRole("cell", { name: "Republic Day" })).toBeVisible();
  await checkPage(staff, "schedule settings");
  await staff.getByRole("button", { name: "Remove Holidays entry 1" }).click();
  await expect(staff.getByRole("cell", { name: "Republic Day" })).toHaveCount(0);
});
