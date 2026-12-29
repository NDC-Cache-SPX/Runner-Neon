import { CONFIG } from './config.js';
import { classifyCategories } from './categories.js';
import { datePart, normalizeWibTimestampText, numberValue, booleanValue } from './time.js';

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

/** Data mentah untuk dashboard — setara baseData di getDashboardData_ Code.gs. */
export async function loadBaseData(db) {
  const { csvOrders, manualOrders } = await loadOrders(db);
  const merged = mergeManualOrders(csvOrders, manualOrders);
  const [lastImport, checklistMap, assignments, petugas, history, workMap] = await Promise.all([
    loadLastImport(db),
    loadChecklistMap(db),
    loadAssignments(db),
    loadPetugas(db),
    loadHistory(db),
    loadWorkMap(db)
  ]);
  return {
    importedOrdersCount: csvOrders.length,
    manualOrdersCount: manualOrders.length,
    allOrders: merged.allOrders,
    csvOrders: merged.csvOrders,
    manualOrders: merged.manualOrders,
    lastImport,
    checklistMap,
    assignments,
    petugas,
    history,
    workMap
  };
}
