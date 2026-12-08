// npm run backup [-- <directory>]
const { connect, backup, timestampDir, main } = require("./lib");

main(async () => {
    const directory = process.argv[2] || timestampDir();
    const manifest = await backup(await connect(), directory);
    for (const [name, { count }] of Object.entries(manifest)) console.log(`  ${name}: ${count}`);
    console.log(`Backup written to ${directory}\nIt contains personal data and password hashes: store it securely.`);
});
