import crypto from 'node:crypto';
import { CONFIG } from './config.js';
import { query } from './db.js';

function authError(message) {
  const error = new Error(message);
  error.authCode = 'AUTH';
  return error;
}

function csrfSecret() {
  const value = process.env.SESSION_SECRET || process.env.PIC_PASSWORD || '';
  if (!value) throw new Error('SESSION_SECRET atau PIC_PASSWORD belum diatur di environment API.');
  return value;
}

/**
 * Token CSRF bertanda tangan HMAC: "<expEpochSeconds>.<hmac>".
 * Tidak butuh tabel, jadi tetap valid di beberapa instance serverless.
 */
export function issueCsrfToken() {
  const exp = Math.floor(Date.now() / 1000) + CONFIG.csrfTtlSeconds;
  const sig = crypto.createHmac('sha256', csrfSecret()).update(String(exp)).digest('hex');
  return `${exp}.${sig}`;
}

export function verifyCsrfToken(token) {
  const text = String(token || '');
  const match = text.match(/^(\d{10})\.([a-f0-9]{64})$/);
  if (!match) return false;
  const exp = Number(match[1]);
  if (exp < Math.floor(Date.now() / 1000)) return false;
  const expected = crypto.createHmac('sha256', csrfSecret()).update(String(exp)).digest('hex');
  const given = Buffer.from(match[2], 'hex');
  const want = Buffer.from(expected, 'hex');
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

export async function createSession(data) {
  const token = crypto.randomBytes(24).toString('hex');
  const expires = new Date(Date.now() + CONFIG.sessionTtlSeconds * 1000);
  await query(
    'insert into sessions (token, user_data, expires_at) values ($1, $2::jsonb, $3)',
    [token, JSON.stringify(data), expires.toISOString()]
  );
  // Bersihkan sesi kedaluwarsa saat ada login baru agar tabel tidak terus membesar.
  await query('delete from sessions where expires_at <= now()').catch(() => {});
  return token;
}

export async function requireSession(token) {
  const clean = String(token || '').trim();
  if (!clean || !/^[A-Za-z0-9]{20,80}$/.test(clean)) throw authError('Sesi berakhir. Silakan masuk lagi.');
  const { rows } = await query('select user_data, expires_at from sessions where token = $1', [clean]);
  const row = rows[0];
  if (!row || new Date(row.expires_at).getTime() <= Date.now()) {
    if (row) await query('delete from sessions where token = $1', [clean]).catch(() => {});
    throw authError('Sesi berakhir. Silakan masuk lagi.');
  }
  const session = typeof row.user_data === 'string' ? JSON.parse(row.user_data) : row.user_data;
  if (!session || !session.role) throw authError('Sesi berakhir. Silakan masuk lagi.');
  return session;
}

export { authError };
