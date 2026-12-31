import { CONFIG } from './config.js';
import { COT_TABS } from './cot.js';
import { classifyCategories } from './categories.js';
import { datePart, normalizeWibTimestampText, numberValue, booleanValue } from './time.js';

/** Task tanpa staging (staging_area kosong) dikelompokkan dengan label "—" agar tetap bisa dibagikan. */
export const NO_STAGING = '\u2014';

export function normalizeStagingKey(value) {
  const text = String(value || '').trim();
  if (!text || text === NO_STAGING) return '';
  return text.toLowerCase();
}

export function stagingDisplayName(value) {
  return String(value || '').trim() || NO_STAGING;
}

/** Bersihkan awalan "[...] " pada kolom Operator, sama seperti readOrders_ di Code.gs. */
export function cleanOperator(value) {
  return String(value || '').trim().replace(/^\[[^\]]+\]\s*/, '');
}

export function mapOrderRow(row) {
  const remark = String(row.task_remark || '').trim();
  const createTime = normalizeWibTimestampText(row.create_time);
  const completeTime = normalizeWibTimestampText(row.complete_time);
  return {
    id: String(row.id || '').trim(),
    total: numberValue(row.total),
    binded: numberValue(row.binded),
    rts: numberValue(row.rts),
    staging: String(row.staging_area || '').trim(),
    operator: cleanOperator(row.operator),
    createTime,
    completeTime,
    completeDate: datePart(completeTime),
    status: String(row.status || '').trim(),
    remark,
    categories: classifyCategories(remark),
    sourceIndex: Number.isFinite(Number(row.source_index)) ? Number(row.source_index) : 0,
    source: row.source
  };
}

const ORDER_COLUMNS = `id, total, binded, rts, staging_area, operator, create_time, complete_time, status, task_remark, source, source_index`;

export async function loadOrders(db) {
  const { rows } = await db.query(`select ${ORDER_COLUMNS} from orders order by source, source_index, id`);
  const csv = [];
  const manual = [];
  rows.forEach((row) => {
    const order = mapOrderRow(row);
    if (!order.id) return;
    if (row.source === 'manual') manual.push(order);
    else csv.push(order);
  });
  return { csvOrders: csv, manualOrders: manual };
}

/** ManualOrders menimpa baris CSV dengan ID sama; urutan CSV dipertahankan untuk seri. */
export function mergeManualOrders(importedOrders, manualOrders) {
  const manualIds = Object.create(null);
  manualOrders.forEach((order) => {
    const key = String(order.id || '').trim().toUpperCase();
    if (!key) return;
    if (manualIds[key]) throw new Error('Cache Order Task duplikat pada tab ManualOrders: ' + order.id + '.');
    manualIds[key] = true;
  });
  const csvOrders = importedOrders.filter((order) => !manualIds[String(order.id || '').trim().toUpperCase()]);
  const allOrders = csvOrders.concat(manualOrders);
  allOrders.forEach((order, index) => { order.sourceIndex = index; });
  return { csvOrders, manualOrders: manualOrders.slice(), allOrders };
}

export async function loadLastImport(db) {
  const { rows } = await db.query(
    'select imported_at, filename, rows_imported, h1_applied, h1_date from import_log order by id desc limit 1'
  );
  const row = rows[0];
  if (!row || !String(row.imported_at || '').trim()) return null;
  return {
    importedAt: normalizeWibTimestampText(row.imported_at),
    filename: String(row.filename || ''),
    rowsImported: numberValue(row.rows_imported),
    h1Applied: booleanValue(row.h1_applied),
    h1Date: String(row.h1_date || '').trim()
  };
}

export async function loadChecklistMap(db) {
  const map = Object.create(null);
  const { rows } = await db.query('select task_id, checked, updated_at, checked_by from checklist');
  rows.forEach((row) => {
    const id = String(row.task_id || '').trim();
    if (!id) return;
    map[id] = {
      checked: booleanValue(row.checked),
      updatedAt: normalizeWibTimestampText(row.updated_at),
      checkedBy: String(row.checked_by || '').trim()
    };
  });
  return map;
}

export async function loadAssignments(db) {
  const map = Object.create(null);
  const { rows } = await db.query(
    'select task_id, ops_id, runner_name, deadline, priority, assigned_by, assigned_at from assignments'
  );
  rows.forEach((row) => {
    const id = String(row.task_id || '').trim();
    if (!id) return;
    map[id] = {
      opsId: String(row.ops_id || '').trim(),
      name: String(row.runner_name || '').trim(),
      deadline: String(row.deadline || '').trim(),
      priority: String(row.priority || 'Normal').trim() || 'Normal',
      by: String(row.assigned_by || '').trim(),
      at: normalizeWibTimestampText(row.assigned_at)
    };
  });
  return map;
}

export async function loadWorkMap(db) {
  const map = Object.create(null);
  const { rows } = await db.query(
    `select task_id, status, priority, pause_reason, fail_reason, evidence_note,
            (evidence_photo <> '') as has_photo, started_at, completed_at, updated_at, updated_by
     from work_items`
  );
  rows.forEach((row) => {
    const id = String(row.task_id || '').trim();
    if (!id) return;
    map[id] = {
      status: String(row.status || 'terbuka').trim(),
      priority: String(row.priority || 'Normal').trim() || 'Normal',
      pauseReason: String(row.pause_reason || '').trim(),
      failReason: String(row.fail_reason || '').trim(),
      evidenceNote: String(row.evidence_note || '').trim(),
      hasPhoto: booleanValue(row.has_photo),
      startedAt: normalizeWibTimestampText(row.started_at),
      completedAt: normalizeWibTimestampText(row.completed_at),
      updatedAt: normalizeWibTimestampText(row.updated_at),
      updatedBy: String(row.updated_by || '').trim()
    };
  });
  return map;
}

export function splitOperators(value) {
  return String(value || '').split(/[,;/]+/).map((part) => part.trim()).filter(Boolean);
}

export async function loadPetugas(db) {
  const { rows } = await db.query('select ops_id, name, area, operators from petugas order by created_at, ops_id');
  const people = [];
  rows.forEach((row) => {
    const opsId = String(row.ops_id || '').trim();
    const name = String(row.name || '').trim();
    if (!opsId || !name) return;
    const operators = Array.isArray(row.operators) ? row.operators.map((v) => String(v || '').trim()).filter(Boolean) : [];
    people.push({ opsId, name, area: String(row.area || '').trim().toUpperCase(), operators });
  });
  return people;
}

export async function loadHistory(db) {
  const { rows } = await db.query(
    `select time, by_name, staging_area, runner_name, task_count, mode, deadline, task_ids, ops_id
     from history order by id desc limit $1`,
    [CONFIG.historyLimit]
  );
  return rows.map((row) => {
    const ids = String(row.task_ids || '').split(',').map((id) => id.trim()).filter(Boolean);
    return {
      time: normalizeWibTimestampText(row.time),
      by: String(row.by_name || '').trim(),
      area: String(row.staging_area || '').trim(),
      runner: String(row.runner_name || '').trim(),
      count: numberValue(row.task_count) || ids.length,
      mode: String(row.mode || '').trim(),
      deadline: String(row.deadline || '').trim(),
      opsId: String(row.ops_id || '').trim(),
      ids
    };
  });
}

export async function loadCleanupLog(db) {
  const { rows } = await db.query(
    'select id, at, by_name, kind, rows_removed, detail from cleanup_log order by id desc limit $1',
    [CONFIG.historyLimit]
  );
  return rows.map((row) => ({
    id: Number(row.id),
    at: normalizeWibTimestampText(row.at),
    by: String(row.by_name || '').trim(),
    kind: String(row.kind || '').trim(),
    rows: numberValue(row.rows_removed),
    detail: String(row.detail || '').trim()
  }));
}

/** ---------- Sumber data utama: snapshot Monitoring COT (blok 3) ---------- */

export const DEFAULT_COT_TAB = COT_TABS[0];

export function normalizeCotTab(value) {
  const text = String(value || '').trim();
  return COT_TABS.indexOf(text) >= 0 ? text : DEFAULT_COT_TAB;
}

function firstText(...values) {
  for (const value of values) {
    const text = String(value === null || value === undefined ? '' : value).trim();
    if (text) return text;
  }
  return '';
}

function firstNumber(...values) {
  for (const value of values) {
    if (value === null || value === undefined || String(value).trim() === '') continue;
    const number = numberValue(value);
    if (Number.isFinite(number)) return number;
  }
  return 0;
}

/** Baris COT: binded = blok 3 Z (binded terbaru), staging = blok 3 AC (staging terbaru). */
function mapCotOrderRow(row, fallback) {
  const fb = fallback || {};
  const remark = firstText(row.o_remark, row.c_remark, fb.remark);
  const createTime = normalizeWibTimestampText(firstText(row.o_create_time, row.c_create_time, fb.createTime));
  const completeTime = normalizeWibTimestampText(firstText(row.o_complete_time, row.c_complete_time, fb.completeTime));
  return {
    id: String(row.task_id || '').trim(),
    total: firstNumber(row.control_total, row.o_total, row.c_total, fb.total),
    binded: numberValue(row.binded_latest),
    rts: firstNumber(row.o_rts, row.c_rts, fb.rts),
    staging: firstText(row.staging_latest, row.o_staging_area, fb.staging, row.c_staging_area),
    operator: cleanOperator(firstText(row.o_operator, row.c_operator, fb.operator)),
    createTime,
    completeTime,
    completeDate: datePart(completeTime),
    status: firstText(row.o_status, row.c_status, fb.status),
    remark,
    categories: classifyCategories(remark),
    sourceIndex: Number.isFinite(Number(row.source_index)) ? Number(row.source_index) : 0,
    source: 'cot',
    cot: {
      bindedLocked: numberValue(row.binded_locked),
      bindedLatest: numberValue(row.binded_latest),
      bindedLowest: numberValue(row.binded_lowest),
      stagingLocked: String(row.staging_locked || '').trim(),
      stagingLatest: String(row.staging_latest || '').trim(),
      indicator: String(row.indicator || '').trim()
    }
  };
}

const COT_SELECT = `
  select c.task_id, c.total as control_total, c.binded_locked, c.binded_latest, c.binded_lowest,
         c.staging_locked, c.staging_latest, c.indicator, c.source_index,
         o.total as o_total, o.rts as o_rts, o.staging_area as o_staging_area, o.operator as o_operator,
         o.create_time as o_create_time, o.complete_time as o_complete_time, o.status as o_status, o.task_remark as o_remark,
         cl.total as c_total, cl.rts as c_rts, cl.staging_area as c_staging_area, cl.operator as c_operator,
         cl.create_time as c_create_time, cl.complete_time as c_complete_time, cl.status as c_status, cl.task_remark as c_remark
  from cot_snapshot_control c
  left join cot_snapshot_orders o on o.snapshot_id = c.snapshot_id and o.task_id = c.task_id
  left join cot_cutoff cl on cl.tab = $2 and cl.task_id = c.task_id`;

/** Snapshot terbaru per tab COT yang tersedia. */
export async function loadCotTabs(db) {
  const { rows } = await db.query(
    `select distinct on (tab) id, tab, captured_at, block1_rows, block2_rows, block3_rows
     from cot_snapshots
     where tab = any($1::text[])
     order by tab, id desc`,
    [COT_TABS]
  );
  const byTab = new Map(rows.map((row) => [row.tab, {
    id: Number(row.id),
    tab: row.tab,
    capturedAt: String(row.captured_at || ''),
    block1Rows: Number(row.block1_rows || 0),
    block2Rows: Number(row.block2_rows || 0),
    block3Rows: Number(row.block3_rows || 0)
  }]));
  return COT_TABS.filter((tab) => byTab.has(tab)).map((tab) => byTab.get(tab));
}

async function loadCotOrderRows(db, snapshotId, tab, fallbackMap) {
  const { rows } = await db.query(
    `${COT_SELECT}
     where c.snapshot_id = $1 and c.binded_latest > 0
     order by c.source_index, c.task_id`,
    [snapshotId, tab]
  );
  const orders = [];
  for (const row of rows) {
    const id = String(row.task_id || '').trim();
    if (!id) continue;
    orders.push(mapCotOrderRow(row, fallbackMap.get(id.toUpperCase())));
  }
  return orders;
}

/** Cari satu task di sumber aktif (COT tab terpilih, lalu order CSV/manual). */
export async function findOrderById(db, taskId, tab) {
  const id = String(taskId || '').trim();
  if (!id) return null;
  const tabName = normalizeCotTab(tab);
  const fallbackResult = await db.query(
    `select ${ORDER_COLUMNS} from orders where id = $1 order by source desc limit 1`,
    [id]
  );
  const fallback = fallbackResult.rows[0] ? mapOrderRow(fallbackResult.rows[0]) : null;
  const latest = await db.query('select id from cot_snapshots where tab = $1 order by id desc limit 1', [tabName]);
  if (latest.rows[0]) {
    const { rows } = await db.query(
      `${COT_SELECT}
       where c.snapshot_id = $1 and c.task_id = $3 and c.binded_latest > 0
       limit 1`,
      [Number(latest.rows[0].id), tabName, id]
    );
    if (rows[0]) return mapCotOrderRow(rows[0], fallback || undefined);
  }
  return fallback;
}

/**
 * Data mentah untuk dashboard.
 * Sumber utama = snapshot COT terbaru tab terpilih (blok 3: binded terbaru + staging terbaru).
 * CSV/manual = pelengkap: mengisi kolom kosong dan menambah task yang belum ada di COT.
 */
export async function loadBaseData(db, options) {
  const tab = normalizeCotTab(options && options.tab);
  const [orders, cotTabs, lastImport, checklistMap, assignments, petugas, history, cleanupLog, workMap] = await Promise.all([
    loadOrders(db),
    loadCotTabs(db),
    loadLastImport(db),
    loadChecklistMap(db),
    loadAssignments(db),
    loadPetugas(db),
    loadHistory(db),
    loadCleanupLog(db),
    loadWorkMap(db)
  ]);
  const merged = mergeManualOrders(orders.csvOrders, orders.manualOrders);
  const fallbackMap = new Map();
  merged.allOrders.forEach((order) => {
    if (order.id) fallbackMap.set(order.id.toUpperCase(), order);
  });

  const snapshot = cotTabs.find((item) => item.tab === tab) || null;
  const cotOrders = snapshot ? await loadCotOrderRows(db, snapshot.id, tab, fallbackMap) : [];
  const cotIds = new Set(cotOrders.map((order) => order.id.toUpperCase()));
  const h1Applied = Boolean(lastImport && lastImport.h1Applied && lastImport.h1Date);
  const visibleCsv = h1Applied
    ? merged.csvOrders.filter((order) => order.completeDate === lastImport.h1Date)
    : merged.csvOrders;

  let allOrders;
  if (cotOrders.length) {
    const extras = visibleCsv.concat(merged.manualOrders)
      .filter((order) => order.id && !cotIds.has(order.id.toUpperCase()));
    allOrders = cotOrders.concat(extras);
  } else {
    // Belum ada snapshot COT: pakai CSV H-1 + manual seperti sebelumnya.
    allOrders = visibleCsv.concat(merged.manualOrders);
  }
  allOrders.forEach((order, index) => { order.sourceIndex = index; });

  return {
    selectedTab: tab,
    cotTabs,
    cotSnapshot: snapshot,
    cotRows: cotOrders.length,
    cotOrders,
    importedOrdersCount: orders.csvOrders.length,
    manualOrdersCount: orders.manualOrders.length,
    allOrders,
    csvOrders: merged.csvOrders,
    manualOrders: merged.manualOrders,
    lastImport,
    checklistMap,
    assignments,
    petugas,
    history,
    cleanupLog,
    workMap
  };
}
