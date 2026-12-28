// Server HTTP Node biasa (tanpa Vercel) untuk API Runner Checklist.
//
// Cara pakai:
//   PORT=8080 DATABASE_URL=... PIC_PASSWORD=... SESSION_SECRET=... node server.js
//   atau lokal dengan file .env:  node --env-file=.env server.js
//
// Semua permintaan ke /api (atau path lain) diteruskan ke handler di api/index.js.
// Endpoint: GET /api?action=bootstrap, POST /api dengan body JSON {action, payload, csrfToken, sessionToken}.
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import apiHandler from './api/index.js';
import { closePool } from './lib/db.js';

const MAX_BODY_BYTES = 5 * 1024 * 1024; // cukup untuk CSV 2 MB + JSON escaping

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error('Data permintaan terlalu besar.');
        error.statusCode = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload, headers) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...(headers || {})
  });
  res.end(body);
}

/** Jalankan handler gaya Vercel dengan objek req/res Node http. */
export async function handleNodeRequest(req, res) {
  const url = new URL(req.url || '/', 'http://localhost');
  const query = {};
  url.searchParams.forEach((value, key) => { query[key] = value; });
  let body = {};
  if (req.method === 'POST') {
    const raw = await readBody(req);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        body = parsed && typeof parsed === 'object' ? parsed : {};
      } catch (error) {
        sendJson(res, 400, { ok: false, error: 'Data permintaan tidak dapat dibaca.' });
        return;
      }
    }
  }

  const extraHeaders = {};
  const vercelReq = { method: req.method, query, body, headers: req.headers };
  const vercelRes = {
    setHeader(key, value) { extraHeaders[key] = value; },
    status(code) {
      vercelRes.statusCode = code;
      return vercelRes;
    },
    json(payload) {
      sendJson(res, vercelRes.statusCode || 200, payload, extraHeaders);
      return vercelRes;
    },
    end() {
      res.writeHead(vercelRes.statusCode || 200, extraHeaders);
      res.end();
      return vercelRes;
    }
  };
  await apiHandler(vercelReq, vercelRes);
}

export function createServer() {
  return http.createServer((req, res) => {
    handleNodeRequest(req, res).catch((error) => {
      console.error('Permintaan API gagal:', error && error.message ? error.message : error);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'Permintaan gagal diproses.' });
      } else {
        res.end();
      }
    });
  });
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  for (const name of ['DATABASE_URL', 'PIC_PASSWORD', 'SESSION_SECRET']) {
    if (!process.env[name]) console.warn(`Peringatan: environment variable ${name} belum diatur.`);
  }
  const port = Number(process.env.PORT || 3000);
  const server = createServer();
  server.listen(port, '0.0.0.0', () => {
    console.log(`API Runner Checklist berjalan di http://0.0.0.0:${port}/api`);
  });
  const shutdown = () => {
    server.close(async () => {
      await closePool();
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
