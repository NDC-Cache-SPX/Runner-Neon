// Impor file pelengkap: CSV/TSV dan XLSX/XLS. Bisa beberapa file sekaligus.
import XLSX from 'xlsx';
import { CONFIG } from './config.js';
import { parseAndValidateCsv, parseAndValidateRows } from './csv.js';

export const IMPORT_EXTENSIONS = Object.freeze(['.csv', '.txt', '.tsv', '.xlsx', '.xls']);

export function fileExtension(filename) {
  const match = /(\.[a-z0-9]+)$/i.exec(String(filename || ''));
  return match ? match[1].toLowerCase() : '';
}

function rowsFromWorkbook(file) {
  const name = String(file.filename || 'data.xlsx');
  const base64 = String(file.contentBase64 || '').replace(/^data:[^;]+;base64,/, '');
  if (!base64) throw new Error(name + ': File kosong atau tidak terbaca.');
  let workbook;
  try {
    workbook = XLSX.read(Buffer.from(base64, 'base64'), { type: 'buffer', cellDates: false });
  } catch (error) {
    throw new Error(name + ': File XLSX tidak dapat dibaca.');
  }
  const sheetName = workbook.SheetNames && workbook.SheetNames[0];
  if (!sheetName) throw new Error(name + ': File XLSX tidak punya lembar kerja.');
  return XLSX.utils.sheet_to_json(workbook.Sheets[sheetName], { header: 1, raw: true, defval: '' });
}

/** Baca semua file (CSV/XLSX) menjadi satu daftar baris tervalidasi. */
export function parseImportFiles(files) {
  const list = Array.isArray(files) ? files : [];
  if (!list.length) throw new Error('Pilih minimal satu file CSV atau XLSX.');
  if (list.length > CONFIG.maxImportFiles) throw new Error('Maksimum ' + CONFIG.maxImportFiles + ' file per impor.');

  const seen = new Set();
  const rows = [];
  const perFile = [];
  let duplicateRowsSkipped = 0;

  for (const file of list) {
    const filename = String(file && file.filename || 'data').replace(/[\\/:*?"<>|\u0000-\u001F]/g, '_').slice(0, 120);
    const ext = fileExtension(filename);
    if (IMPORT_EXTENSIONS.indexOf(ext) < 0) {
      throw new Error(filename + ': Jenis file tidak didukung. Gunakan CSV atau XLSX.');
    }
    let result;
    if (ext === '.xlsx' || ext === '.xls') {
      result = parseAndValidateRows(rowsFromWorkbook(file), { seen, filename, startCount: rows.length });
    } else {
      const text = String(file && file.content || '').replace(/^\uFEFF/, '');
      if (!text.trim()) throw new Error(filename + ': File kosong atau tidak terbaca.');
      result = parseAndValidateCsv(text, { seen, filename });
    }
    rows.push(...result.rows);
    duplicateRowsSkipped += result.duplicateRowsSkipped;
    perFile.push({ filename, rowsImported: result.rows.length, duplicateRowsSkipped: result.duplicateRowsSkipped });
    if (rows.length > CONFIG.maxDataRows) throw new Error('Data melebihi batas 50.000 baris task.');
  }

  return { rows, duplicateRowsSkipped, files: perFile };
}
