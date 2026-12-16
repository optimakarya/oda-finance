require("dotenv").config();
const { initPool, getDbStatus } = require("./pool");
const { migrateAndSeed } = require("./migrate");

(async () => {
  try {
    await initPool();
    await migrateAndSeed();
    console.log("Migration & seed completed successfully:", getDbStatus());
    process.exit(0);
  } catch (err) {
    console.error("Migration failed:", err);
    process.exit(1);
  }
})();
