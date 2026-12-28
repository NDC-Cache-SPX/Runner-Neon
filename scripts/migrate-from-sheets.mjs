// Migrasi data dari tab spreadsheet (hasil ekspor CSV per tab) ke PostgreSQL (Neon).
//
// Cara pakai:
//   1. Di Google Sheets: File -> Download -> Comma-separated values (.csv) untuk tiap tab.
//      Simpan dengan nama: CacheOrders.csv, ManualOrders.csv, Checklist.csv, ImportLog.csv,
//      Petugas.csv, Penugasan.csv, RiwayatTugas.csv di folder ./sheets-export.
//   2. Uji tanpa database:  node scripts/migrate-from-sheets.mjs --dry-run
//   3. Terapkan:            DATABASE_URL=postgresql://... node scripts/migrate-from-sheets.mjs
//      Opsi: --dir <folder> (default ./sheets-export), --dry-run.
//
// Skrip mengganti seluruh isi tabel (truncate) lalu mengisi ulang dari CSV. Aman dijalankan ulang.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { ORDER_HEADERS } from '../lib/config.js';
import { parseCsv } from '../lib/csv.js';
import { booleanValue, formatNowWib, normalizeWibTimestampText, numberValue } from '../lib/time.js';
import { splitOperators } from '../lib/store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

function parseArgs(argv) {
  const args = { dir: path.join(root, 'sheets-export'), dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--dir' && argv[i + 1]) { args.dir = path.resolve(argv[i + 1]); i++; }
  }
  return args;
}

async function readTab(dir, fileName, requiredHeaders) {
  const filePath = path.join(dir, fileName);
  let text;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    throw new Error(`File ${fileName} tidak ditemukan di ${dir}.`);
  }
  const parsed = parseCsv(text.replace(/^\uFEFF/, ''));
  if (!parsed.length) throw new Error(`File ${fileName} kosong.`);
  const header = parsed[0].map((cell) => String(cell || '').trim().toLowerCase());
  const index = {};
  header.forEach((name, i) => { if (name) index[name] = i; });
  const missing = requiredHeaders.filter((name) => index[name.toLowerCase()] === undefined);
  if (missing.length) throw new Error(`Kolom wajib ${fileName} tidak ditemukan: ${missing.join(', ')}`);

  const rows = [];
  for (let r = 1; r < parsed.length; r++) {
    const cells = parsed[r] || [];
    if (cells.every((cell) => String(cell || '').trim() === '')) continue;
    rows.push({
      get(name) {
        const i = index[name.toLowerCase()];
        if (i === undefined) return '';
        return String(cells[i] === undefined || cells[i] === null ? '' : cells[i]).trim();
      }
    });
  }
  return rows;
}

function orderRecord(row, source, sourceIndex, importedAt) {
  return {
    source,
    id: row.get('Cache Order Task'),
    total: Math.trunc(numberValue(row.get('Total Order Quantity'))),
    binded: Math.trunc(numberValue(row.get('Binded Order Quantity'))),
    rts: Math.trunc(numberValue(row.get('RTS Order Quantity'))),
    staging: row.get('Staging Area Name'),
    operator: row.get('Operator'),
    createTime: normalizeWibTimestampText(row.get('Create Time')),
    completeTime: normalizeWibTimestampText(row.get('Complete Time')),
    status: row.get('Status'),
    remark: row.get('Task Remark'),
    sourceIndex,
    importedAt
  };
}

async function loadAll(dir) {
  const importLogRows = await readTab(dir, 'ImportLog.csv', [
    'Imported At (WIB)', 'Filename', 'Rows Imported', 'H-1 Filter Applied', 'H-1 Date'
  ]);
  const importLog = importLogRows
    .filter((row) => row.get('Imported At (WIB)'))
    .map((row) => ({
      importedAt: normalizeWibTimestampText(row.get('Imported At (WIB)')),
      filename: row.get('Filename'),
      rowsImported: Math.trunc(numberValue(row.get('Rows Imported'))),
      h1Applied: booleanValue(row.get('H-1 Filter Applied')),
      h1Date: row.get('H-1 Date')
    }));
  const fallbackImportedAt = importLog.length ? importLog[importLog.length - 1].importedAt : formatNowWib(new Date());

  const cacheRows = await readTab(dir, 'CacheOrders.csv', ORDER_HEADERS);
  const seenCsv = new Set();
  const csvOrders = [];
  let duplicateCsvSkipped = 0;
  for (const row of cacheRows) {
    const id = row.get('Cache Order Task');
    if (!id) continue;
    const key = id.toUpperCase();
    if (seenCsv.has(key)) { duplicateCsvSkipped++; continue; }
    seenCsv.add(key);
    csvOrders.push(orderRecord(row, 'csv', csvOrders.length, fallbackImportedAt));
  }

  const manualRows = await readTab(dir, 'ManualOrders.csv', ORDER_HEADERS);
  const seenManual = new Set();
  const manualOrders = [];
  for (const row of manualRows) {
    const id = row.get('Cache Order Task');
    if (!id) continue;
    const key = id.toUpperCase();
    if (seenManual.has(key)) throw new Error('Cache Order Task duplikat pada tab ManualOrders: ' + id + '.');
    seenManual.add(key);
    manualOrders.push(orderRecord(row, 'manual', manualOrders.length, fallbackImportedAt));
  }

  const checklistRows = await readTab(dir, 'Checklist.csv', [
    'Cache Order Task', 'Paket Tipis Checked', 'Updated At (WIB)'
  ]);
  const checklistMap = new Map();
  for (const row of checklistRows) {
    const id = row.get('Cache Order Task');
    if (!id) continue;
    checklistMap.set(id, {
      taskId: id,
      checked: booleanValue(row.get('Paket Tipis Checked')),
      updatedAt: normalizeWibTimestampText(row.get('Updated At (WIB)')),
      checkedBy: row.get('Diperiksa Oleh')
    });
  }

  const petugasRows = await readTab(dir, 'Petugas.csv', ['OPS ID', 'Nama', 'Staging Area']);
  const petugas = [];
  for (const row of petugasRows) {
    const opsId = row.get('OPS ID');
    const name = row.get('Nama');
    if (!opsId || !name) continue;
    const picText = row.get('PIC') || row.get('Operator');
    petugas.push({
      opsId,
      name,
      area: row.get('Staging Area').toUpperCase(),
      operators: splitOperators(picText)
    });
  }

  const assignmentRows = await readTab(dir, 'Penugasan.csv', [
    'Cache Order Task', 'OPS ID', 'Ditugaskan Ke', 'Batas Waktu', 'Ditugaskan Oleh', 'Ditugaskan Pada (WIB)'
  ]);
  const assignmentMap = new Map();
  for (const row of assignmentRows) {
    const id = row.get('Cache Order Task');
    if (!id) continue;
    assignmentMap.set(id, {
      taskId: id,
      opsId: row.get('OPS ID'),
      runnerName: row.get('Ditugaskan Ke'),
      deadline: row.get('Batas Waktu'),
      assignedBy: row.get('Ditugaskan Oleh'),
      assignedAt: normalizeWibTimestampText(row.get('Ditugaskan Pada (WIB)'))
    });
  }

  const historyRows = await readTab(dir, 'RiwayatTugas.csv', [
    'Waktu (WIB)', 'Oleh', 'Staging Area', 'Runner', 'Jumlah Task', 'Mode', 'Batas Waktu', 'Task IDs', 'OPS ID'
  ]);
  const history = [];
  for (const row of historyRows) {
    const time = normalizeWibTimestampText(row.get('Waktu (WIB)'));
    const runner = row.get('Runner');
    if (!time && !runner) continue;
    const ids = row.get('Task IDs').split(',').map((id) => id.trim()).filter(Boolean);
    history.push({
      time,
      by: row.get('Oleh'),
      area: row.get('Staging Area'),
      runner,
      count: Math.trunc(numberValue(row.get('Jumlah Task'))) || ids.length,
      mode: row.get('Mode'),
      deadline: row.get('Batas Waktu'),
      taskIds: row.get('Task IDs'),
      opsId: row.get('OPS ID')
    });
  }

  return {
    csvOrders,
    manualOrders,
    duplicateCsvSkipped,
    checklist: Array.from(checklistMap.values()),
    importLog,
    petugas,
    assignments: Array.from(assignmentMap.values()),
    history
  };
}

async function insertMany(client, table, columns, rows, chunkSize = 200) {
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
    await client.query(
      `insert into ${table} (${columns.join(', ')}) values ${placeholders.join(', ')}`,
      values
    );
  }
}

async function applyData(data) {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL belum diatur.');
  const useSsl = !/[?&]sslmode=disable\b/.test(connectionString);
  const client = new pg.Client({ connectionString, ssl: useSsl ? { rejectUnauthorized: false } : false });
  await client.connect();
  try {
    await client.query('begin');
    await client.query('truncate table orders, checklist, import_log, petugas, assignments, history, sessions restart identity');

    const orderColumns = ['source', 'id', 'total', 'binded', 'rts', 'staging_area', 'operator', 'create_time', 'complete_time', 'status', 'task_remark', 'source_index', 'imported_at'];
    await insertMany(client, 'orders', orderColumns, data.csvOrders.concat(data.manualOrders).map((order) => [
      order.source, order.id, order.total, order.binded, order.rts, order.staging, order.operator,
      order.createTime, order.completeTime, order.status, order.remark, order.sourceIndex, order.importedAt
    ]));
    await insertMany(client, 'checklist', ['task_id', 'checked', 'updated_at', 'checked_by'],
      data.checklist.map((entry) => [entry.taskId, entry.checked, entry.updatedAt, entry.checkedBy]));
    await insertMany(client, 'import_log', ['imported_at', 'filename', 'rows_imported', 'h1_applied', 'h1_date'],
      data.importLog.map((log) => [log.importedAt, log.filename, log.rowsImported, log.h1Applied, log.h1Date]));
    const now = formatNowWib(new Date());
    await insertMany(client, 'petugas', ['ops_id', 'name', 'area', 'operators', 'created_at', 'updated_at'],
      data.petugas.map((person) => [person.opsId, person.name, person.area, person.operators, now, now]));
    await insertMany(client, 'assignments', ['task_id', 'ops_id', 'runner_name', 'deadline', 'assigned_by', 'assigned_at'],
      data.assignments.map((assignment) => [assignment.taskId, assignment.opsId, assignment.runnerName, assignment.deadline, assignment.assignedBy, assignment.assignedAt]));
    await insertMany(client, 'history', ['time', 'by_name', 'staging_area', 'runner_name', 'task_count', 'mode', 'deadline', 'task_ids', 'ops_id'],
      data.history.map((row) => [row.time, row.by, row.area, row.runner, row.count, row.mode, row.deadline, row.taskIds, row.opsId]));
    await client.query('commit');
  } catch (error) {
    try { await client.query('rollback'); } catch (rollbackError) { /* abaikan */ }
    throw error;
  } finally {
    await client.end();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const data = await loadAll(args.dir);
  const summary = {
    csvOrders: data.csvOrders.length,
    manualOrders: data.manualOrders.length,
    duplicateCsvSkipped: data.duplicateCsvSkipped,
    checklist: data.checklist.length,
    importLog: data.importLog.length,
    petugas: data.petugas.length,
    assignments: data.assignments.length,
    history: data.history.length
  };
  console.log('Ringkasan data dari ' + args.dir + ':');
  console.log(JSON.stringify(summary, null, 2));
  if (args.dryRun) {
    console.log('Mode --dry-run: database tidak diubah.');
    return;
  }
  await applyData(data);
  console.log('Migrasi selesai. Semua tabel diganti dengan data dari spreadsheet.');
}

main().catch((error) => {
  console.error('Migrasi gagal: ' + (error && error.message ? error.message : error));
  process.exit(1);
});
