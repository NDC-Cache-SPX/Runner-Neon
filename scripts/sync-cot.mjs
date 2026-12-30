// Ambil blok 1, 2, 3 dari tab "monitoring COT 1" dan "monitoring COT 2"
// (spreadsheet Monitoring mandiri), catat waktu ambil WIB, lalu simpan ke Neon.
//
// Aturan simpan:
//   - Blok 1 -> tabel cot_cutoff. Dikunci sekali; ID yang sudah ada tidak ditimpa.
//   - Blok 2 -> tabel cot_snapshots + cot_snapshot_orders. Tiap kali ambil = snapshot
//     baru dengan captured_at sendiri. Snapshot lama tidak pernah ditimpa.
//   - Blok 3 -> tabel cot_snapshot_control, ikut snapshot yang sama.
//
// Kredensial Google (pilih salah satu):
//   - GOOGLE_SERVICE_ACCOUNT_JSON : path file JSON service account atau isi JSON-nya.
//     Sheet harus dibagikan (Viewer) ke email service account.
//   - GOOGLE_API_KEY              : API key Google Sheets; sheet harus bisa dibaca link.
//
// Variabel lain: COT_SPREADSHEET_ID (default spreadsheet Monitoring mandiri),
//                DATABASE_URL (wajib kecuali --dry-run).
//
// Contoh:
//   node --env-file=.env scripts/sync-cot.mjs --dry-run
//   node --env-file=.env scripts/sync-cot.mjs
//   node scripts/sync-cot.mjs --input data.json --dry-run   (uji tanpa Google)

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { connectionConfig } from '../lib/db.js';
import { formatNowWib } from '../lib/time.js';
import { COT_TABS, lastIdRowNumber, parseControlRows, parseOrderRows, sameRows } from '../lib/cot.js';

const DEFAULT_SPREADSHEET_ID = '1UIYKfBEI5b7LWmyKlYdWe8HgM81p7BFIsSJMyMB-KR4';

function parseArgs(argv) {
  const args = { dryRun: false, input: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--input' && argv[i + 1]) { args.input = path.resolve(argv[i + 1]); i++; }
  }
  return args;
}

function base64url(value) {
  return Buffer.from(value).toString('base64url');
}

/** Tukar JWT service account menjadi access token Google. */
async function serviceAccountToken(serviceAccount) {
  if (!serviceAccount.client_email || !serviceAccount.private_key) {
    throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON tidak berisi client_email dan private_key.');
  }
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64url(JSON.stringify({
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/spreadsheets.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(header + '.' + claim);
  const signature = signer.sign(serviceAccount.private_key).toString('base64url');
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: header + '.' + claim + '.' + signature
    })
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.access_token) {
    throw new Error('Gagal mengambil token Google: ' + (json.error_description || json.error || response.status));
  }
  return json.access_token;
}

async function resolveAuth(env) {
  const raw = String(env.GOOGLE_SERVICE_ACCOUNT_JSON || '').trim();
  if (raw) {
    const text = raw.startsWith('{') ? raw : await fs.readFile(path.resolve(raw), 'utf8');
    return { type: 'token', token: await serviceAccountToken(JSON.parse(text)) };
  }
  const apiKey = String(env.GOOGLE_API_KEY || '').trim();
  if (apiKey) return { type: 'key', key: apiKey };
  throw new Error('Kredensial Google belum diatur. Isi GOOGLE_SERVICE_ACCOUNT_JSON (disarankan) atau GOOGLE_API_KEY.');
}

async function sheetsBatchGet(spreadsheetId, ranges, auth) {
  const url = new URL('https://sheets.googleapis.com/v4/spreadsheets/' + encodeURIComponent(spreadsheetId) + '/values:batchGet');
  for (const range of ranges) url.searchParams.append('ranges', range);
  url.searchParams.set('valueRenderOption', 'FORMATTED_VALUE');
  url.searchParams.set('dateTimeRenderOption', 'FORMATTED_STRING');
  if (auth.type === 'key') url.searchParams.set('key', auth.key);
  const headers = auth.type === 'token' ? { Authorization: 'Bearer ' + auth.token } : {};
  const response = await fetch(url, { headers });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch (error) { /* biarkan null */ }
  if (!response.ok) {
    const detail = json && json.error && json.error.message ? json.error.message : text.slice(0, 300);
    throw new Error('Google Sheets API ' + response.status + ': ' + detail);
  }
  const map = new Map();
  (json && json.valueRanges ? json.valueRanges : []).forEach((valueRange, index) => {
    map.set(ranges[index], valueRange.values || []);
  });
  return map;
}

function block3Range(tab, lastRow) {
  return `'${tab}'!W3:BR${lastRow}`;
}

/** Baca semua tab dari Google Sheets. */
async function readFromSheets(spreadsheetId) {
  const auth = await resolveAuth(process.env);
  const firstRanges = COT_TABS.flatMap((tab) => [`'${tab}'!A3:J`, `'${tab}'!L3:U`, `'${tab}'!W3:W`]);
  const first = await sheetsBatchGet(spreadsheetId, firstRanges, auth);

  const parts = COT_TABS.map((tab) => {
    const lastRow = lastIdRowNumber(first.get(`'${tab}'!W3:W`) || []);
    return {
      tab,
      block1Rows: first.get(`'${tab}'!A3:J`) || [],
      block2Rows: first.get(`'${tab}'!L3:U`) || [],
      block3Range: lastRow ? block3Range(tab, lastRow) : ''
    };
  });

  const controlRanges = parts.map((part) => part.block3Range).filter(Boolean);
  const control = controlRanges.length ? await sheetsBatchGet(spreadsheetId, controlRanges, auth) : new Map();

  // Baca ulang blok 2: pastikan isinya tidak berubah saat proses baca (PIC bisa menimpa kapan saja).
  const verifyRanges = COT_TABS.map((tab) => `'${tab}'!L3:U`);
  const verify = await sheetsBatchGet(spreadsheetId, verifyRanges, auth);

  return parts.map((part) => {
    const after = verify.get(`'${part.tab}'!L3:U`) || [];
    if (!sameRows(part.block2Rows, after)) {
      throw new Error(`Blok 2 pada ${part.tab} berubah saat dibaca. Jalankan ulang skrip.`);
    }
    return {
      tab: part.tab,
      block1Rows: part.block1Rows,
      block2Rows: part.block2Rows,
      block3Rows: part.block3Range ? (control.get(part.block3Range) || []) : []
    };
  });
}

/** Baca dari file JSON hasil tangkapan nilai mentah (untuk uji tanpa Google). */
async function readFromInput(filePath) {
  const raw = JSON.parse(await fs.readFile(filePath, 'utf8'));
  return COT_TABS.map((tab) => {
    const item = raw[tab] || {};
    return {
      tab,
      block1Rows: item.block1 || [],
      block2Rows: item.block2 || [],
      block3Rows: item.block3 || []
    };
  });
}

function buildPayload(rawTabs) {
  return rawTabs.map((entry) => {
    const cutoff = parseOrderRows(entry.block1Rows);
    const snapshot = parseOrderRows(entry.block2Rows);
    const control = parseControlRows(entry.block3Rows);
    return {
      tab: entry.tab,
      cutoff: cutoff.orders,
      cutoffDuplicates: cutoff.duplicates,
      snapshot: snapshot.orders,
      snapshotDuplicates: snapshot.duplicates,
      control: control.rows,
      controlDuplicates: control.duplicates
    };
  });
}

/**
 * Insert banyak baris per potongan. `conflict` opsional, mis. 'on conflict (tab, task_id) do nothing'.
 * Mengembalikan jumlah baris yang benar-benar masuk.
 */
async function insertMany(client, table, columns, rows, conflict = '') {
  let inserted = 0;
  const chunkSize = 200;
  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize);
    const values = [];
    const placeholders = chunk.map((row) => {
      const slots = row.map((value) => {
        values.push(value);
        return '$' + values.length;
      });
      return '(' + slots.join(', ') + ')';
    });
    const result = await client.query(
      `insert into ${table} (${columns.join(', ')}) values ${placeholders.join(', ')} ${conflict}`.trim(),
      values
    );
    inserted += result.rowCount || 0;
  }
  return inserted;
}

async function saveToDatabase(payload, capturedAt) {
  const client = new pg.Client(connectionConfig(process.env.DATABASE_URL));
  await client.connect();
  const summary = [];
  try {
    await client.query('begin');
    for (const data of payload) {
      // Blok 1: kunci sekali. ID yang sudah ada dibiarkan apa adanya.
      const cutoffInserted = await insertMany(client, 'cot_cutoff',
        ['tab', 'task_id', 'total', 'binded', 'rts', 'staging_area', 'operator', 'create_time', 'complete_time', 'status', 'task_remark', 'captured_at'],
        data.cutoff.map((row) => [
          data.tab, row.taskId, row.total, row.binded, row.rts, row.staging, row.operator,
          row.createTime, row.completeTime, row.status, row.remark, capturedAt
        ]),
        'on conflict (tab, task_id) do nothing'
      );

      const snapshotResult = await client.query(
        `insert into cot_snapshots (tab, captured_at, block1_rows, block2_rows, block3_rows)
         values ($1, $2, $3, $4, $5) returning id`,
        [data.tab, capturedAt, data.cutoff.length, data.snapshot.length, data.control.length]
      );
      const snapshotId = snapshotResult.rows[0].id;

      await insertMany(client, 'cot_snapshot_orders',
        ['snapshot_id', 'task_id', 'total', 'binded', 'rts', 'staging_area', 'operator', 'create_time', 'complete_time', 'status', 'task_remark', 'source_index'],
        data.snapshot.map((row, index) => [
          snapshotId, row.taskId, row.total, row.binded, row.rts, row.staging, row.operator,
          row.createTime, row.completeTime, row.status, row.remark, index
        ])
      );

      await insertMany(client, 'cot_snapshot_control',
        ['snapshot_id', 'task_id', 'total', 'binded_locked', 'binded_latest', 'binded_lowest', 'staging_locked', 'staging_latest', 'indicator', 'source_index'],
        data.control.map((row, index) => [
          snapshotId, row.taskId, row.total, row.bindedLocked, row.bindedLatest, row.bindedLowest,
          row.stagingLocked, row.stagingLatest, row.indicator, index
        ])
      );

      summary.push({ tab: data.tab, snapshotId, cutoffInserted, cutoffKept: data.cutoff.length - cutoffInserted });
    }
    await client.query('commit');
    return summary;
  } catch (error) {
    try { await client.query('rollback'); } catch (rollbackError) { /* abaikan */ }
    if (error && error.code === '42P01') {
      throw new Error('Tabel COT belum ada di database. Jalankan dulu: npm run db:schema');
    }
    throw error;
  } finally {
    await client.end();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dryRun && !process.env.DATABASE_URL) throw new Error('DATABASE_URL belum diatur.');
  const capturedAt = formatNowWib(new Date());
  const spreadsheetId = process.env.COT_SPREADSHEET_ID || DEFAULT_SPREADSHEET_ID;
  const rawTabs = args.input ? await readFromInput(args.input) : await readFromSheets(spreadsheetId);
  const payload = buildPayload(rawTabs);

  console.log('Waktu ambil (WIB): ' + capturedAt);
  for (const data of payload) {
    console.log(
      `${data.tab}: blok 1 ${data.cutoff.length} task (duplikat ${data.cutoffDuplicates}), ` +
      `blok 2 ${data.snapshot.length} task (duplikat ${data.snapshotDuplicates}), ` +
      `blok 3 ${data.control.length} task (duplikat ${data.controlDuplicates})`
    );
  }

  if (args.dryRun) {
    console.log('Mode --dry-run: database tidak diubah.');
    return;
  }

  const summary = await saveToDatabase(payload, capturedAt);
  for (const item of summary) {
    console.log(
      `${item.tab}: snapshot #${item.snapshotId} tersimpan; ` +
      `blok 1 dikunci baru ${item.cutoffInserted}, tetap ${item.cutoffKept}.`
    );
  }
  console.log('Selesai. Snapshot blok 2 lama tidak diubah.');
}

main().catch((error) => {
  console.error('Sinkronisasi COT gagal: ' + (error && error.message ? error.message : error));
  process.exit(1);
});
