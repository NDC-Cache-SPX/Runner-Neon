import { CONFIG, ORDER_HEADERS } from './config.js';

/** Parser CSV sederhana (RFC 4180): dukung kutip ganda, koma di dalam kutip, CRLF. */
export function parseCsv(text) {
  const source = String(text === null || text === undefined ? '' : text);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (source.charAt(i + 1) === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (source.charAt(i + 1) === '\n') continue;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function parseNonNegativeInteger(value, fieldName, rowNumber) {
  const text = String(value || '').trim();
  if (!text) return 0;
  if (!/^\d+$/.test(text)) {
    throw new Error(`${fieldName} harus berupa angka bulat nonnegatif pada baris CSV ${rowNumber}.`);
  }
  const number = Number(text);
  if (!Number.isSafeInteger(number)) throw new Error(`${fieldName} di luar batas angka pada baris CSV ${rowNumber}.`);
  return number;
}

/**
 * Validasi CSV seperti Code.gs (parseAndValidateCsv_):
 * - semua kolom ORDER_HEADERS wajib ada,
 * - Binded Order Quantity > 5,
 * - duplikat ID dalam satu file diabaikan (baris pertama dipakai),
 * - maksimum 50.000 baris.
 */
export function parseAndValidateCsv(csvText) {
  const parsed = parseCsv(csvText);
  if (!parsed || parsed.length < 2) throw new Error('CSV harus berisi header dan minimal satu baris task.');

  const header = parsed[0].map((cell) => String(cell || '').replace(/^\uFEFF/, '').trim().toLowerCase());
  const indexes = {};
  header.forEach((name, index) => { if (name) indexes[name] = index; });
  const missing = ORDER_HEADERS.filter((name) => indexes[name.toLowerCase()] === undefined);
  if (missing.length) throw new Error('Kolom CSV belum sesuai. Kolom wajib tidak ditemukan: ' + missing.join(', '));

  const seen = Object.create(null);
  const rows = [];
  let nonBlankSourceRows = 0;
  let duplicateRowsSkipped = 0;

  for (let r = 1; r < parsed.length; r++) {
    const source = parsed[r] || [];
    const allBlank = source.every((cell) => String(cell || '').trim() === '');
    if (allBlank) continue;
    nonBlankSourceRows++;
    const get = (name) => {
      const value = source[indexes[name.toLowerCase()]];
      return String(value === undefined || value === null ? '' : value).trim();
    };

    const id = get('Cache Order Task');
    if (!id) throw new Error('Cache Order Task kosong pada baris CSV ' + (r + 1) + '.');
    if (id.length > 120) throw new Error('Cache Order Task terlalu panjang pada baris CSV ' + (r + 1) + '.');

    const total = parseNonNegativeInteger(get('Total Order Quantity'), 'Total Order Quantity', r + 1);
    const binded = parseNonNegativeInteger(get('Binded Order Quantity'), 'Binded Order Quantity', r + 1);
    const rts = parseNonNegativeInteger(get('RTS Order Quantity'), 'RTS Order Quantity', r + 1);
    const createTime = get('Create Time');
    const completeTime = get('Complete Time');
    if (completeTime && !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(completeTime)) {
      throw new Error('Format Complete Time tidak dikenali pada baris CSV ' + (r + 1) + '.');
    }

    if (binded <= CONFIG.minBindedExclusive) continue;

    const duplicateKey = id.toUpperCase();
    if (seen[duplicateKey]) {
      duplicateRowsSkipped++;
      continue;
    }
    seen[duplicateKey] = true;

    rows.push({
      id,
      total,
      binded,
      rts,
      staging: get('Staging Area Name'),
      operator: get('Operator'),
      createTime,
      completeTime,
      status: get('Status'),
      remark: get('Task Remark')
    });
    if (rows.length > CONFIG.maxDataRows) throw new Error('CSV melebihi batas 50.000 baris task.');
  }

  if (!nonBlankSourceRows) throw new Error('Tidak ada baris task yang dapat diimpor.');
  return { rows, duplicateRowsSkipped };
}
