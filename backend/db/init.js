const fs = require('fs');
const path = require('path');
const db = require('./connection');
const { seed } = require('./seed');

/** Create missing tables and, on a new database, add the starting data. */
async function initDatabase() {
  const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await db.transaction(async (tx) => {
    // Two instances may start at once during a deploy.
    await tx.exec('SELECT pg_advisory_xact_lock(724001)');
    await tx.exec(schema);
    if (!(await tx.get("SELECT value FROM app_meta WHERE key = 'seeded'"))) {
      await seed(tx);
      await tx.run("INSERT INTO app_meta (key, value) VALUES ('seeded', '1')");
      console.log('[db] New database: starting data added');
    }
  });
}

module.exports = { initDatabase };

if (require.main === module) {
  initDatabase()
    .then(() => console.log('Database ready'))
    .catch((err) => {
      console.error('Database setup failed:', err.message);
      process.exitCode = 1;
    })
    .finally(() => db.close());
}
