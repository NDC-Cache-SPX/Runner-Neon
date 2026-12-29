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
    ssl: sslMode === 'disable' ? false : { rejectUnauthorized: false },
    // Neon punya alamat IPv4 dan IPv6. Di lingkungan tanpa IPv6 (mis. Vercel),
    // percobaan IPv6 bisa timeout dan membuat koneksi gagal. Pakai IPv4 saja.
    family: 4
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

const TRANSIENT_CODES = ['ETIMEDOUT', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'];

function isTransientDbError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  if (TRANSIENT_CODES.indexOf(code) >= 0) return true;
  const text = String(error.message || '');
  if (/timeout exceeded when trying to connect/i.test(text)) return true;
  if (Array.isArray(error.errors) && error.errors.some((item) => TRANSIENT_CODES.indexOf(String(item && item.code || '')) >= 0)) return true;
  return false;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Ambil koneksi dari pool; ulangi bila koneksi gagal karena gangguan jaringan sesaat. */
export async function connectWithRetry(attempts) {
  const max = attempts || 3;
  let lastError = null;
  for (let i = 0; i < max; i++) {
    try {
      return await getPool().connect();
    } catch (error) {
      lastError = error;
      if (!isTransientDbError(error) || i === max - 1) throw error;
      await sleep(250 * (i + 1));
    }
  }
  throw lastError;
}

export async function query(text, params) {
  let lastError = null;
  for (let i = 0; i < 3; i++) {
    try {
      return await getPool().query(text, params);
    } catch (error) {
      lastError = error;
      if (!isTransientDbError(error) || i === 2) throw error;
      await sleep(250 * (i + 1));
    }
  }
  throw lastError;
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
  const client = await connectWithRetry(3);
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
