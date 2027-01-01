/**
 * Reset menu_items to seed-menu.js, replacing menu edits made in the admin dashboard.
 * Usage: node scripts/reseed-menu.js   (needs DATABASE_URL)
 */
const db = require('../db/connection');
const { syncMenuFromSeed } = require('../db/sync-menu-from-seed');

syncMenuFromSeed(db)
  .then((count) => console.log(`Menu reseeded: ${count} items active, other items marked out of stock.`))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => db.close());
