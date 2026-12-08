// Creates the first administrator, or resets an administrator's password.
//   npm run create-admin                      interactive
//   ADMIN_ID=.. ADMIN_NAME=.. ADMIN_PASSWORD=.. npm run create-admin
//   npm run create-admin -- --reset           reset an existing admin
const readline = require("readline");
const { connect, main } = require("./lib");
const User = require("../src/models/User");
const Session = require("../src/models/Session");
const { hashPassword, passwordProblem } = require("../src/lib/security");

function ask(question, hidden = false) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (text) => { if (text.includes(question)) process.stdout.write(question); };
    return new Promise((resolve) => rl.question(question, (answer) => { rl.close(); if (hidden) process.stdout.write("\n"); resolve(answer.trim()); }));
}

main(async () => {
    const reset = process.argv.includes("--reset");
    await connect();
    await User.createIndexes();

    const fromEnv = process.env.ADMIN_ID && process.env.ADMIN_PASSWORD;
    if (!fromEnv && !process.stdin.isTTY) throw new Error("Set ADMIN_ID and ADMIN_PASSWORD, or run in an interactive terminal.");
    const staffId = (process.env.ADMIN_ID || (await ask("Admin staff ID: "))).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(staffId)) throw new Error("Use 3-32 letters, numbers, - or _ for the ID.");

    const existing = await User.findOne({ staffId });
    if (reset) {
        if (existing?.role !== "admin") throw new Error("No administrator has that ID.");
    } else {
        if (existing) throw new Error("That ID is already in use.");
        if (await User.exists({ role: "admin" })) throw new Error("An administrator already exists. Use --reset to recover access.");
    }

    const name = reset ? existing.name : process.env.ADMIN_NAME || (fromEnv ? "Administrator" : await ask("Full name: "));
    let password = process.env.ADMIN_PASSWORD;
    if (!password) {
        password = await ask("Password: ", true);
        if (password !== (await ask("Repeat password: ", true))) throw new Error("Passwords do not match.");
    }
    const problem = passwordProblem(password, [staffId]);
    if (problem) throw new Error(problem);

    // A password that passed through the environment must be changed at first sign-in.
    const fields = { password: await hashPassword(password), mustChangePassword: Boolean(fromEnv), active: true };
    if (reset) {
        await User.updateOne({ _id: existing._id }, { $set: fields });
        await Session.deleteMany({ user: existing._id });
        console.log(`Password reset for ${staffId}; existing sessions signed out.`);
    } else {
        await User.create({ ...fields, name: name || "Administrator", staffId, role: "admin" });
        console.log(`Administrator ${staffId} created.`);
    }
});
