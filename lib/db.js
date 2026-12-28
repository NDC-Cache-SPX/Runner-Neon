import pg from 'pg';

const { Pool } = pg;
let pool = null;

/**
 * Opsi koneksi dari DATABASE_URL. Parameter sslmode/channel_binding dibuang
 * karena SSL diatur eksplisit (menghindari peringatan pg soal sslmode=require).
 */
export function connectionConfig(connectionString) {
  if (!connectionString) throw new Error('DATABASE_URL belum diatur.');
  const url = new URL(connectionString);
  const sslMode = (url.searchParams.get('sslmode') || '').toLowerCase();
  url.searchParams.delete('sslmode');
  url.searchParams.delete('channel_binding');
  return {
    connectionString: url.toString(),
    ssl: sslMode === 'disable' ? false : { rejectUnauthorized: false }
  };
}

/** Pool koneksi Neon. DATABASE_URL wajib diisi di environment API. */
export function getPool() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL belum diatur di environment API.');
  if (!pool) {
    pool = new Pool({
      ...connectionConfig(process.env.DATABASE_URL),
      max: 3,
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000
    });
    // Neon bisa menutup koneksi idle; jangan biarkan error itu mematikan proses.
    pool.on('error', (error) => {
      console.error('Koneksi database idle bermasalah:', error && error.message ? error.message : error);
    });
  }
  return pool;
}

export function query(text, params) {
  return getPool().query(text, params);
}

/** Tutup pool koneksi (dipakai saat server dihentikan). */
export async function closePool() {
  if (!pool) return;
  const current = pool;
  pool = null;
  await current.end().catch(() => {});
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
