import pg from 'pg';

const { Pool } = pg;
let pool = null;

/** Pool koneksi Neon. DATABASE_URL wajib diisi di environment API. */
export function getPool() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL belum diatur di environment API.');
  if (!pool) {
    const connectionString = process.env.DATABASE_URL;
    const useSsl = !/[?&]sslmode=disable\b/.test(connectionString);
    pool = new Pool({
      connectionString,
      ssl: useSsl ? { rejectUnauthorized: false } : false,
      max: 3
    });
  }
  return pool;
}

export function query(text, params) {
  return getPool().query(text, params);
}

/** Jalankan beberapa query dalam satu transaksi. */
export async function withTransaction(fn) {
  const client = await getPool().connect();
  try {
    await client.query('begin');
    const result = await fn(client);
    await client.query('commit');
    return result;
  } catch (error) {
    try { await client.query('rollback'); } catch (rollbackError) { /* abaikan */ }
    throw error;
  } finally {
    client.release();
  }
}
