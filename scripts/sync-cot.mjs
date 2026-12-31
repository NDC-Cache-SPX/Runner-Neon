// Ambil blok 1, 2, 3 dari tab "monitoring COT 1" dan "monitoring COT 2"
// (spreadsheet Monitoring mandiri), catat waktu ambil WIB, lalu simpan ke Neon.
//
// Logika baca dan simpan ada di lib/cot-sync.js dan dipakai juga oleh aksi
// "syncCot" (tombol Sinkron dari sheet di menu PIC).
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

import path from 'node:path';
import { closePool } from '../lib/db.js';
import { formatNowWib } from '../lib/time.js';
import {
  DEFAULT_SPREADSHEET_ID, buildPayload, readFromInput, readFromSheets, saveToDatabase
} from '../lib/cot-sync.js';

function parseArgs(argv) {
  const args = { dryRun: false, input: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--input' && argv[i + 1]) { args.input = path.resolve(argv[i + 1]); i++; }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dryRun && !process.env.DATABASE_URL) throw new Error('DATABASE_URL belum diatur.');
  const capturedAt = formatNowWib(new Date());
  const spreadsheetId = process.env.COT_SPREADSHEET_ID || DEFAULT_SPREADSHEET_ID;
  const rawTabs = args.input ? await readFromInput(args.input) : await readFromSheets(spreadsheetId, process.env);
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
  process.exitCode = 1;
}).finally(async () => {
  await closePool().catch(() => {});
});
