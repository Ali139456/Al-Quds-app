/**
 * Postgres (Supabase) connection and small query helpers.
 * SQL is written with `?` placeholders; they are converted to $1, $2, ... here.
 */
const { Pool, types } = require('pg');

// Keep the JSON shapes the apps already expect.
const INT8 = 20;
const NUMERIC = 1700;
const TIMESTAMPTZ = 1184;
const parsers = {
  [INT8]: Number,
  [NUMERIC]: Number,
  // "YYYY-MM-DD HH:MM:SS" in UTC
  [TIMESTAMPTZ]: (v) => {
    const d = new Date(types.getTypeParser(TIMESTAMPTZ)(v));
    return Number.isNaN(d.getTime()) ? v : d.toISOString().slice(0, 19).replace('T', ' ');
  },
};
const customTypes = {
  getTypeParser: (oid, format) => parsers[oid] || types.getTypeParser(oid, format),
};

let pool = null;

function poolConfig() {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL is not set');
  let url;
  try {
    url = new URL(raw);
  } catch (_) {
    throw new Error('DATABASE_URL is not a valid URL (encode special characters in the password)');
  }
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  url.searchParams.delete('sslmode'); // the ssl option below decides
  const ca = process.env.DATABASE_CA_CERT;
  return {
    connectionString: url.toString(),
    // Traffic is always encrypted. Set DATABASE_CA_CERT (Supabase > Database > SSL) to also verify the server.
    ssl: isLocal ? false : ca ? { ca: ca.replace(/\\n/g, '\n') } : { rejectUnauthorized: false },
    max: Number(process.env.DATABASE_POOL_MAX) || 8,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    types: customTypes,
  };
}

function getPool() {
  if (!pool) {
    pool = new Pool(poolConfig());
    pool.on('error', (err) => console.error('[db] idle client error:', err.message));
  }
  return pool;
}

/** Replace ? placeholders, leaving quoted strings alone. */
function toPg(sql) {
  let n = 0;
  return sql.replace(/'(?:[^']|'')*'|\?/g, (m) => (m === '?' ? '$' + ++n : m));
}

function helpers(getClient) {
  const query = (sql, params = []) => getClient().query(toPg(sql), params);
  const all = async (sql, params) => (await query(sql, params)).rows;
  const get = async (sql, params) => (await query(sql, params)).rows[0] ?? null;
  const run = async (sql, params) => (await query(sql, params)).rowCount;
  return { run, all, get };
}

/** Run fn(tx) in one transaction; any error rolls everything back. */
async function transaction(fn) {
  const client = await getPool().connect();
  let broken;
  try {
    await client.query('BEGIN');
    const result = await fn({ ...helpers(() => client), exec: (sql) => client.query(sql) });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      broken = rollbackErr;
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

async function close() {
  if (pool) await pool.end();
  pool = null;
}

module.exports = { ...helpers(getPool), transaction, close };
