// Pembaca blok spreadsheet "Monitoring mandiri" (tab monitoring COT 1 / COT 2).
//
// Susunan tiap tab (data mulai baris 3):
//   Blok 1  A:J  daftar kerja yang dikunci saat cutoff
//   Blok 2  L:U  data terbaru (ditimpa PIC tiap update)
//   Blok 3  W:AC kontrol: banding blok 1 vs blok 2 (hasil rumus sheet)

import { normalizeWibTimestampText, numberValue } from './time.js';

export const COT_TABS = Object.freeze(['monitoring COT 1', 'monitoring COT 2']);

function pad2(value) {
  return String(value || '').padStart(2, '0');
}

/** "27/12/2026 23:06" -> "2026-12-27 23:06:00" WIB. Format ISO dinormalkan juga. */
export function normalizeSheetTime(value) {
  const text = String(value === null || value === undefined ? '' : value).trim();
  if (!text) return '';
  const match = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
  if (match) {
    const date = `${match[3]}-${pad2(match[2])}-${pad2(match[1])}`;
    if (match[4] === undefined) return date;
    return `${date} ${pad2(match[4])}:${pad2(match[5])}:${pad2(match[6] || '0')}`;
  }
  return normalizeWibTimestampText(text);
}

function cell(row, index) {
  const value = row ? row[index] : '';
  return String(value === null || value === undefined ? '' : value).trim();
}

function toInt(value) {
  return Math.trunc(numberValue(value));
}

/**
 * Blok 1 dan blok 2 punya 10 kolom yang sama (A:J / L:U).
 * Baris tanpa Cache Order Task diabaikan. Duplikat ID: baris pertama dipakai.
 */
export function parseOrderRows(rows) {
  const orders = [];
  const seen = new Set();
  let duplicates = 0;
  for (const row of rows || []) {
    const taskId = cell(row, 0);
    if (!taskId) continue;
    const key = taskId.toUpperCase();
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    orders.push({
      taskId,
      total: toInt(cell(row, 1)),
      binded: toInt(cell(row, 2)),
      rts: toInt(cell(row, 3)),
      staging: cell(row, 4),
      operator: cell(row, 5),
      createTime: normalizeSheetTime(cell(row, 6)),
      completeTime: normalizeSheetTime(cell(row, 7)),
      status: cell(row, 8),
      remark: cell(row, 9)
    });
  }
  return { orders, duplicates };
}

/**
 * Blok 3 (W:BR): W id, X total, Y binded terkunci, Z binded terbaru,
 * AA binded terendah, AB staging terkunci, AC staging terbaru, AE indikator
 * (Proses / Belum Proses / Done). Kolom lain sampai BR belum dipakai.
 * Nilai 0 dari VLOOKUP yang tidak menemukan task di blok 2 tetap disimpan apa adanya.
 */
export function parseControlRows(rows) {
  const rowsOut = [];
  const seen = new Set();
  let duplicates = 0;
  for (const row of rows || []) {
    const taskId = cell(row, 0);
    if (!taskId) continue;
    const key = taskId.toUpperCase();
    if (seen.has(key)) {
      duplicates++;
      continue;
    }
    seen.add(key);
    rowsOut.push({
      taskId,
      total: toInt(cell(row, 1)),
      bindedLocked: toInt(cell(row, 2)),
      bindedLatest: toInt(cell(row, 3)),
      bindedLowest: toInt(cell(row, 4)),
      stagingLocked: cell(row, 5),
      stagingLatest: cell(row, 6),
      indicator: cell(row, 8)
    });
  }
  return { rows: rowsOut, duplicates };
}

/** Nomor baris sheet terakhir yang punya ID task di kolom pertama (data mulai baris 3). 0 = kosong. */
export function lastIdRowNumber(rows) {
  const list = rows || [];
  for (let i = list.length - 1; i >= 0; i--) {
    if (cell(list[i], 0)) return i + 3;
  }
  return 0;
}

function trimRow(row) {
  const cells = (row || []).map((value) => String(value === null || value === undefined ? '' : value).trim());
  while (cells.length && cells[cells.length - 1] === '') cells.pop();
  return cells;
}

/** Bandingkan isi blok 2 saat dibaca awal dengan pembacaan ulang. */
export function sameRows(a, b) {
  const left = a || [];
  const right = b || [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const x = trimRow(left[i]);
    const y = trimRow(right[i]);
    if (x.length !== y.length) return false;
    for (let j = 0; j < x.length; j++) {
      if (x[j] !== y[j]) return false;
    }
  }
  return true;
}
