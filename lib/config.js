export const ORDER_HEADERS = Object.freeze([
  'Cache Order Task',
  'Total Order Quantity',
  'Binded Order Quantity',
  'RTS Order Quantity',
  'Staging Area Name',
  'Operator',
  'Create Time',
  'Complete Time',
  'Status',
  'Task Remark'
]);

export const CATEGORY_NAMES = Object.freeze(['Reguler', 'Paket Tipis', 'Bulky', 'Liquid', 'MESIN', 'KACA', "AL QUR'AN"]);

export const CONFIG = Object.freeze({
  timeZone: 'Asia/Jakarta',
  allowedOrigins: String(process.env.ALLOWED_ORIGINS || 'https://ndc-cache-spx.github.io,http://localhost:3000,http://127.0.0.1:3000')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean),
  sessionTtlSeconds: 21600,
  historyLimit: 30,
  pageSizeDefault: 50,
  pageSizeMax: 100,
  maxCsvChars: 2 * 1024 * 1024,
  maxImportChars: 4 * 1024 * 1024,
  maxImportFiles: 5,
  maxDataRows: 50000,
  minBindedExclusive: 5,
  csrfTtlSeconds: 600
});
