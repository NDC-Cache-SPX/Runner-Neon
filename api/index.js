import { handleAction } from '../lib/app.js';

// Sinkronisasi COT membaca sheet lalu menyimpan snapshot; butuh waktu lebih dari default.
export const maxDuration = 60;
import { issueCsrfToken } from '../lib/auth.js';
import { CONFIG } from '../lib/config.js';

function applyCors(req, res) {
  const origin = String(req.headers.origin || '');
  if (origin && CONFIG.allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function parseBody(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    throw new Error('Data permintaan tidak dapat dibaca.');
  }
}

/**
 * Vercel Function — POST /api
 * GET /api?action=bootstrap juga didukung.
 */
export default async function handler(req, res) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  let action = '';
  let payload = {};
  let csrfToken = '';
  let sessionToken = '';

  try {
    if (req.method === 'GET') {
      action = String((req.query && req.query.action) || '');
      if (action !== 'bootstrap') {
        res.status(405).json({ ok: false, error: 'Gunakan POST untuk aksi ini.' });
        return;
      }
    } else if (req.method === 'POST') {
      const body = parseBody(req.body);
      action = String(body.action || '');
      payload = body.payload && typeof body.payload === 'object' ? body.payload : {};
      csrfToken = String(body.csrfToken || '');
      sessionToken = String(body.sessionToken || '');
    } else {
      res.status(405).json({ ok: false, error: 'Metode tidak didukung.' });
      return;
    }

    const result = await handleAction(action, payload, { csrfToken, sessionToken });
    res.status(200).json(result);
  } catch (error) {
    let nextToken = '';
    try { nextToken = issueCsrfToken(); } catch (tokenError) { nextToken = ''; }
    res.status(200).json({
      ok: false,
      error: (error && error.message) || 'Permintaan gagal diproses.',
      csrfToken: nextToken
    });
  }
}
