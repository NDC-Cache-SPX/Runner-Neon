import { CONFIG } from './config.js';

const DELIMITERS = [',', ';', '\t'];

/** Parser CSV/TSV sederhana (RFC 4180): dukung kutip ganda, pemisah di dalam kutip, CRLF. */
export function parseCsv(text, delimiter) {
  const sep = delimiter || ',';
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
    } else if (ch === sep) {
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

/** Tebak pemisah dari baris pertama yang berisi: koma, titik koma, atau tab. */
export function detectDelimiter(text) {
  const source = String(text || '');
  const lines = source.split(/\r?\n/);
  let line = '';
  for (const candidate of lines) {
    if (candidate.trim()) { line = candidate; break; }
  }
  if (!line) return ',';
  let best = ',';
  let bestCount = 0;
  for (const sep of DELIMITERS) {
    let count = 0;
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line.charAt(i);
      if (ch === '"') inQuotes = !inQuotes;
      else if (ch === sep && !inQuotes) count++;
    }
    if (count > bestCount) { best = sep; bestCount = count; }
  }
  return best;
}

const HEADER_ALIASES = Object.freeze({
  'cache order task': 'id',
  'cache order id': 'id',
  'cache order': 'id',
  'task id': 'id',
  'order id': 'id',
  'id task': 'id',
  'id order': 'id',
  'id': 'id',
  'awb': 'id',
  'no resi': 'id',
  'nomor resi': 'id',
  'nomor task': 'id',
  'total order quantity': 'total',
  'total order qty': 'total',
  'total qty': 'total',
  'total quantity': 'total',
  'total': 'total',
  'binded order quantity': 'binded',
  'binded order qty': 'binded',
  'binded qty': 'binded',
  'binded quantity': 'binded',
  'binded': 'binded',
  'terikat': 'binded',
  'rts order quantity': 'rts',
  'rts order qty': 'rts',
  'rts qty': 'rts',
  'rts quantity': 'rts',
  'rts': 'rts',
  'staging area name': 'staging',
  'staging area': 'staging',
  'staging name': 'staging',
  'staging': 'staging',
  'area': 'staging',
  'area staging': 'staging',
  'operator': 'operator',
  'operator name': 'operator',
  'nama operator': 'operator',
  'create time': 'createTime',
  'created at': 'createTime',
  'created time': 'createTime',
  'create date': 'createTime',
  'complete time': 'completeTime',
  'completed at': 'completeTime',
  'completed time': 'completeTime',
  'complete date': 'completeTime',
  'status': 'status',
  'task remark': 'remark',
  'remark': 'remark',
  'remarks': 'remark',
  'catatan': 'remark',
  'catatan task': 'remark',
  'keterangan': 'remark'
});

const HEADER_LABELS = Object.freeze({
  id: 'Cache Order Task',
  binded: 'Binded Order Quantity',
  total: 'Total Order Quantity',
  rts: 'RTS Order Quantity',
  staging: 'Staging Area Name',
  operator: 'Operator',
  createTime: 'Create Time',
  completeTime: 'Complete Time',
  status: 'Status',
  remark: 'Task Remark'
});

function normalizeHeaderName(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/^\uFEFF/, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function mapHeaderRow(row) {
  const indexes = {};
  (row || []).forEach((cell, index) => {
    const field = HEADER_ALIASES[normalizeHeaderName(cell)];
    if (field && indexes[field] === undefined) indexes[field] = index;
  });
  return indexes;
}

function cellText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function pad2(value) {
  return String(value || '').padStart(2, '0');
}

/** Angka bulat longgar: "1.234", "1,234", "12.0", spasi. Kosong = 0. */
function parseCount(value, fieldName, rowNumber) {
  const text = cellText(value).replace(/\s+/g, '');
  if (!text) return 0;
  let number;
  if (/^\d+$/.test(text)) number = Number(text);
  else if (/^\d{1,3}([.,]\d{3})+$/.test(text)) number = Number(text.replace(/[.,]/g, ''));
  else if (/^\d+[.,]\d+$/.test(text)) number = Math.trunc(Number(text.replace(',', '.')));
  else throw new Error(`${fieldName} harus berupa angka bulat nonnegatif pada baris ${rowNumber}.`);
  if (!Number.isSafeInteger(number)) throw new Error(`${fieldName} di luar batas angka pada baris ${rowNumber}.`);
  return number;
}

/** Serial tanggal Excel (1900) -> "yyyy-MM-dd HH:mm:ss" waktu lembar kerja. */
function excelSerialToText(serial) {
  const wholeDays = Math.floor(serial);
  const fraction = serial - wholeDays;
  const base = new Date(Date.UTC(1899, 11, 30) + wholeDays * 86400000);
  const totalSeconds = Math.round(fraction * 86400);
  const stamp = new Date(base.getTime() + totalSeconds * 1000);
  return `${stamp.getUTCFullYear()}-${pad2(stamp.getUTCMonth() + 1)}-${pad2(stamp.getUTCDate())} ` +
    `${pad2(stamp.getUTCHours())}:${pad2(stamp.getUTCMinutes())}:${pad2(stamp.getUTCSeconds())}`;
}

/** Normalisasi waktu dari CSV/XLSX: ISO, dd/mm/yyyy, atau serial Excel. Teks lain dikembalikan apa adanya. */
export function normalizeImportTime(value) {
  const text = cellText(value);
  if (!text) return '';
  if (/^\d{5}(\.\d+)?$/.test(text) && Number(text) > 20000 && Number(text) < 80000) {
    return excelSerialToText(Number(text));
  }
  let match = text.match(/^(\d{4})[./-](\d{1,2})[./-](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
  if (match) {
    const date = `${match[1]}-${pad2(match[2])}-${pad2(match[3])}`;
    if (match[4] === undefined) return date;
    return `${date} ${pad2(match[4])}:${pad2(match[5])}:${pad2(match[6] || '0')}`;
  }
  match = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:[ ,T]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
  if (match) {
    const date = `${match[3]}-${pad2(match[2])}-${pad2(match[1])}`;
    if (match[4] === undefined) return date;
    return `${date} ${pad2(match[4])}:${pad2(match[5])}:${pad2(match[6] || '0')}`;
  }
  return text;
}

/**
 * Validasi baris 2D (hasil CSV atau XLSX):
 * - header dicari otomatis (urutan kolom bebas, nama kolom longgar),
 * - wajib ada kolom ID dan Binded; kolom lain opsional,
 * - Binded Order Quantity > 5,
 * - duplikat ID diabaikan (baris pertama dipakai), termasuk lintas file,
 * - maksimum 50.000 baris.
 */
export function parseAndValidateRows(rawRows, options) {
  const opts = options || {};
  const filename = opts.filename ? opts.filename + ': ' : '';
  const rowsIn = Array.isArray(rawRows) ? rawRows : [];
  let headerIndex = -1;
  let indexes = {};
  for (let i = 0; i < Math.min(rowsIn.length, 20); i++) {
    const mapped = mapHeaderRow(rowsIn[i]);
    if (mapped.id !== undefined && mapped.binded !== undefined) {
      headerIndex = i;
      indexes = mapped;
      break;
    }
    if (headerIndex < 0 && mapped.id !== undefined) {
      headerIndex = i;
      indexes = mapped;
    }
  }
  if (headerIndex < 0) throw new Error(filename + 'Header tidak ditemukan. Pastikan ada kolom Cache Order Task dan Binded Order Quantity.');

  const missing = ['id', 'binded'].filter((field) => indexes[field] === undefined);
  if (missing.length) {
    throw new Error(filename + 'Kolom wajib tidak ditemukan: ' + missing.map((field) => HEADER_LABELS[field]).join(', ') + '.');
  }

  const seen = opts.seen instanceof Set ? opts.seen : new Set();
  const rows = [];
  let nonBlankSourceRows = 0;
  let duplicateRowsSkipped = 0;

  for (let r = headerIndex + 1; r < rowsIn.length; r++) {
    const source = rowsIn[r] || [];
    const allBlank = source.every((cell) => cellText(cell) === '');
    if (allBlank) continue;
    nonBlankSourceRows++;
    const rowNumber = r + 1;
    const get = (field) => {
      const index = indexes[field];
      if (index === undefined) return '';
      return cellText(source[index]);
    };

    const id = get('id');
    if (!id) throw new Error(filename + 'Cache Order Task kosong pada baris ' + rowNumber + '.');
    if (id.length > 120) throw new Error(filename + 'Cache Order Task terlalu panjang pada baris ' + rowNumber + '.');

    const total = parseCount(get('total'), 'Total Order Quantity', rowNumber);
    const binded = parseCount(get('binded'), 'Binded Order Quantity', rowNumber);
    const rts = parseCount(get('rts'), 'RTS Order Quantity', rowNumber);
    if (binded <= CONFIG.minBindedExclusive) continue;

    const duplicateKey = id.toUpperCase();
    if (seen.has(duplicateKey)) {
      duplicateRowsSkipped++;
      continue;
    }
    seen.add(duplicateKey);

    rows.push({
      id,
      total,
      binded,
      rts,
      staging: get('staging'),
      operator: get('operator'),
      createTime: normalizeImportTime(get('createTime')),
      completeTime: normalizeImportTime(get('completeTime')),
      status: get('status'),
      remark: get('remark')
    });
    if (rows.length + (opts.startCount || 0) > CONFIG.maxDataRows) {
      throw new Error('Data melebihi batas 50.000 baris task.');
    }
  }

  if (!nonBlankSourceRows) throw new Error(filename + 'Tidak ada baris task yang dapat diimpor.');
  return { rows, duplicateRowsSkipped, nonBlankSourceRows };
}

/** Validasi teks CSV (pemisah koma, titik koma, atau tab). */
export function parseAndValidateCsv(csvText, options) {
  const delimiter = detectDelimiter(csvText);
  const parsed = parseCsv(csvText, delimiter);
  if (!parsed || parsed.length < 2) throw new Error('CSV harus berisi header dan minimal satu baris task.');
  return parseAndValidateRows(parsed, options);
}
