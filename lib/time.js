const WIB = 'Asia/Jakarta';

const wibFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: WIB,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23'
});

function pad2(value) {
  return String(value || '').padStart(2, '0');
}

function wibParts(date) {
  const map = {};
  for (const part of wibFormatter.formatToParts(date)) map[part.type] = part.value;
  return map;
}

/** "yyyy-MM-dd HH:mm:ss" WIB */
export function formatNowWib(date = new Date()) {
  const p = wibParts(date);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** "HHmm" WIB, dipakai untuk aturan H-1. */
export function wibHhmm(date = new Date()) {
  const p = wibParts(date);
  return `${p.hour}${p.minute}`;
}

/** Tanggal kemarin (yyyy-MM-dd) menurut WIB. */
export function previousWibDate(date = new Date()) {
  const p = wibParts(date);
  const utc = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)) - 24 * 60 * 60 * 1000);
  return `${utc.getUTCFullYear()}-${pad2(utc.getUTCMonth() + 1)}-${pad2(utc.getUTCDate())}`;
}

export function shouldApplyH1(hhmm) {
  const time = String(hhmm || '');
  return /^\d{4}$/.test(time) && time >= '0001' && time <= '1200';
}

function validIsoDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) return '';
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/** Ambil bagian tanggal yyyy-MM-dd dari teks waktu. */
export function datePart(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const p = wibParts(value);
    return `${p.year}-${p.month}-${p.day}`;
  }
  const text = String(value || '').trim();
  let match = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:$|[ T])/);
  if (match) return validIsoDate(Number(match[1]), Number(match[2]), Number(match[3]));

  match = text.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:$|[ T])/);
  if (match) return validIsoDate(Number(match[3]), Number(match[2]), Number(match[1]));
  return '';
}

/** "yyyy-MM-dd HH:mm:ss" dengan jam/menit/detik nol di depan. */
export function normalizeWibTimestampText(value) {
  const text = String(value === null || value === undefined ? '' : value).trim();
  const match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/);
  if (!match) return text;
  return `${match[1]}-${pad2(match[2])}-${pad2(match[3])} ${pad2(match[4])}:${pad2(match[5])}:${pad2(match[6] || '0')}`;
}

export function dateTimeText(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return formatNowWib(value);
  return normalizeWibTimestampText(value);
}

export function numberValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Number(String(value || '').replace(/,/g, '').trim());
  return Number.isFinite(parsed) ? parsed : 0;
}

export function booleanValue(value) {
  if (value === true || value === 1) return true;
  const text = String(value || '').trim().toLowerCase();
  return text === 'true' || text === 'yes' || text === '1';
}
