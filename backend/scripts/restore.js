// npm run restore -- <directory> [--drop]
const { connect, restore, main } = require("./lib");

main(async () => {
    const args = process.argv.slice(2);
    const directory = args.find((a) => !a.startsWith("--"));
    if (!directory) throw new Error("Usage: npm run restore -- <backup-directory> [--drop]");
    const names = await restore(await connect(), directory, { drop: args.includes("--drop") });
    console.log(`Restored: ${names.join(", ")}`);
});
