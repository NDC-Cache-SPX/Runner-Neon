import crypto from 'node:crypto';
import { CONFIG } from './config.js';
import { query, withTransaction } from './db.js';
import { authError, createSession } from './auth.js';
import { parseImportFiles } from './import.js';
import { getDashboard } from './dashboard.js';
import { getCotMonitoring } from './cot-monitor.js';
import { syncCotFromSheets } from './cot-sync.js';
import {
  findOrderById, loadBaseData, normalizeCotTab, normalizeStagingKey, splitOperators
} from './store.js';
import {
  formatNowWib, normalizeWibTimestampText, previousWibDate, shouldApplyH1, wibHhmm
} from './time.js';

function normalizePersonName(value) {
  return String(value || '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

function isOrderChecked(checklistMap, orderId) {
  const entry = checklistMap && checklistMap[orderId];
  return Boolean(entry && entry.checked);
}

function normalizeDeadline(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(text)) throw new Error('Format batas waktu tidak valid. Gunakan JJ:MM.');
  return text;
}

function normalizePriority(value) {
  return String(value || '').trim().toLowerCase() === 'tinggi' ? 'Tinggi' : 'Normal';
}

function cleanWorkText(value, maxLength) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function normalizeWorkPhoto(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(text);
  if (!match) throw new Error('Format foto bukti tidak valid.');
  const bytes = Buffer.byteLength(match[2], 'base64');
  if (bytes > 300 * 1024) throw new Error('Foto bukti terlalu besar. Maksimum 300 KB setelah dikecilkan.');
  return text;
}

const WORK_STATUS_LABEL = {
  terbuka: 'Terbuka',
  dikerjakan: 'Dikerjakan',
  tertunda: 'Tertunda',
  selesai: 'Selesai',
  gagal: 'Gagal'
};

async function workContext(db, taskId, tab) {
  const order = await findOrderById(db, taskId, tab);
  if (!order) throw new Error('Task tidak ditemukan. Muat ulang daftar task.');
  // Query berurutan pada satu client transaksi: pg melarang query bersamaan di client yang sama.
  const assignResult = await db.query('select task_id, ops_id, runner_name, deadline, priority from assignments where task_id = $1', [taskId]);
  const checkResult = await db.query('select checked from checklist where task_id = $1', [taskId]);
  const workResult = await db.query('select status, priority from work_items where task_id = $1', [taskId]);
  const assignment = assignResult.rows[0] || null;
  const checked = Boolean(checkResult.rows[0] && checkResult.rows[0].checked);
  const work = workResult.rows[0] || null;
  let status = work && WORK_STATUS_LABEL[work.status] ? work.status : (checked ? 'selesai' : 'terbuka');
  if (checked && status === 'terbuka') status = 'selesai';
  return { order, assignment, checked, work, status };
}

function assertRunnerAssigned(context, session, taskId) {
  const assignedOpsId = String(context.assignment && context.assignment.ops_id || '').trim().toUpperCase();
  if (!assignedOpsId || assignedOpsId !== String(session.opsId || '').trim().toUpperCase()) {
    throw new Error('Task ' + taskId + ' bukan tugas dari PIC untuk Anda.');
  }
}

async function saveWorkHistory(client, taskId, at, who, role, action, text) {
  await client.query(
    'insert into work_history (task_id, at, who, role, action, text) values ($1, $2, $3, $4, $5, $6)',
    [taskId, at, who, role, action, text]
  );
}

async function upsertWorkRow(client, taskId, fields, now, who) {
  await client.query(
    `insert into work_items (task_id, status, priority, pause_reason, fail_reason, evidence_note, evidence_photo,
                             started_at, completed_at, updated_at, updated_by)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (task_id) do update set
       status = excluded.status, priority = excluded.priority, pause_reason = excluded.pause_reason,
       fail_reason = excluded.fail_reason, evidence_note = excluded.evidence_note,
       evidence_photo = excluded.evidence_photo, started_at = excluded.started_at,
       completed_at = excluded.completed_at, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    [
      taskId, fields.status, fields.priority || 'Normal', fields.pauseReason || '', fields.failReason || '',
      fields.evidenceNote || '', fields.evidencePhoto || '', fields.startedAt || '', fields.completedAt || '', now, who
    ]
  );
}

async function setChecklistRow(client, taskId, checked, now, by) {
  await client.query(
    `insert into checklist (task_id, checked, updated_at, checked_by) values ($1, $2, $3, $4)
     on conflict (task_id) do update
     set checked = excluded.checked, updated_at = excluded.updated_at, checked_by = excluded.checked_by`,
    [taskId, checked, now, by]
  );
}

/** ---------- Arah 1: pekerjaan (status, bukti, riwayat) ---------- */

const WORK_ACTION_TEXT = {
  start: 'Mulai kerja',
  resume: 'Melanjutkan pekerjaan',
  pause: 'Menunda',
  done: 'Menyelesaikan pekerjaan',
  fail: 'Gagal',
  reopen: 'Membuka ulang pekerjaan'
};

async function changeWork(payload, session, action) {
  const taskId = String(payload && payload.taskId || '').trim().slice(0, 200);
  if (!taskId) throw new Error('Task wajib dipilih.');
  const reason = cleanWorkText(payload && payload.reason, 200);
  const note = cleanWorkText(payload && payload.note, 500);
  const photo = normalizeWorkPhoto(payload && payload.photo);
  const who = normalizePersonName(session && session.name) || 'Tidak diketahui';

  return withTransaction(async (client) => {
    const context = await workContext(client, taskId, payload && payload.tab);
    const now = formatNowWib(new Date());
    const priority = normalizePriority((context.assignment && context.assignment.priority) || (context.work && context.work.priority));
    const base = {
      status: context.status,
      priority,
      pauseReason: '',
      failReason: '',
      evidenceNote: (context.work && context.work.evidenceNote) || '',
      evidencePhoto: '',
      startedAt: (context.work && context.work.startedAt) || '',
      completedAt: (context.work && context.work.completedAt) || '',
      updatedAt: now,
      updatedBy: who
    };
    let text = '';

    if (action === 'start') {
      if (!session || session.role !== 'runner') throw authError('Hanya runner yang dapat memulai pekerjaan.');
      assertRunnerAssigned(context, session, taskId);
      if (context.status !== 'terbuka' && context.status !== 'tertunda') {
        throw new Error('Pekerjaan berstatus ' + (WORK_STATUS_LABEL[context.status] || context.status) + ' tidak bisa dimulai.');
      }
      const label = context.status === 'tertunda' ? WORK_ACTION_TEXT.resume : WORK_ACTION_TEXT.start;
      base.status = 'dikerjakan';
      base.startedAt = base.startedAt || now;
      base.pauseReason = '';
      text = label;
    } else if (action === 'pause') {
      if (!session || session.role !== 'runner') throw authError('Hanya runner yang dapat menunda pekerjaan.');
      assertRunnerAssigned(context, session, taskId);
      if (context.status !== 'terbuka' && context.status !== 'dikerjakan') {
        throw new Error('Pekerjaan berstatus ' + (WORK_STATUS_LABEL[context.status] || context.status) + ' tidak bisa ditunda.');
      }
      if (!reason) throw new Error('Pilih alasan tertunda terlebih dahulu.');
      base.status = 'tertunda';
      base.pauseReason = reason;
      text = WORK_ACTION_TEXT.pause + ': ' + reason + (note ? ' · catatan: ' + note : '');
    } else if (action === 'done') {
      if (!session || session.role !== 'runner') throw authError('Hanya runner yang dapat menyelesaikan pekerjaan.');
      assertRunnerAssigned(context, session, taskId);
      if (context.status === 'selesai') throw new Error('Pekerjaan ini sudah selesai.');
      if (context.status === 'gagal') throw new Error('Pekerjaan berstatus Gagal. Minta PIC membuka ulang dulu.');
      base.status = 'selesai';
      base.pauseReason = '';
      base.failReason = '';
      base.evidenceNote = note;
      base.evidencePhoto = photo;
      base.startedAt = base.startedAt || now;
      base.completedAt = now;
      text = WORK_ACTION_TEXT.done + (photo ? ' · foto bukti' : ' · tanpa foto') + (note ? ' · catatan: ' + note : '');
      await setChecklistRow(client, taskId, true, now, who);
    } else if (action === 'fail') {
      if (!session || session.role !== 'runner') throw authError('Hanya runner yang dapat menandai gagal.');
      assertRunnerAssigned(context, session, taskId);
      if (context.status === 'selesai') throw new Error('Pekerjaan ini sudah selesai.');
      if (context.status === 'gagal') throw new Error('Pekerjaan ini sudah berstatus Gagal.');
      if (!reason) throw new Error('Pilih alasan gagal terlebih dahulu.');
      base.status = 'gagal';
      base.pauseReason = '';
      base.failReason = reason;
      base.evidenceNote = note;
      base.evidencePhoto = '';
      text = WORK_ACTION_TEXT.fail + ': ' + reason + (note ? ' · catatan: ' + note : '');
    } else if (action === 'reopen') {
      if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat membuka ulang pekerjaan.');
      if (['selesai', 'gagal', 'tertunda'].indexOf(context.status) < 0) {
        throw new Error('Hanya pekerjaan Selesai, Gagal, atau Tertunda yang bisa dibuka ulang.');
      }
      const from = WORK_STATUS_LABEL[context.status] || context.status;
      base.status = 'terbuka';
      base.pauseReason = '';
      base.failReason = '';
      base.evidenceNote = '';
      base.evidencePhoto = '';
      base.startedAt = '';
      base.completedAt = '';
      text = WORK_ACTION_TEXT.reopen + ' (dari ' + from + ')' + (note ? ' · catatan: ' + note : '');
      await setChecklistRow(client, taskId, false, now, who);
    } else {
      throw new Error('Aksi pekerjaan tidak dikenal.');
    }

    await upsertWorkRow(client, taskId, base, now, who);
    await saveWorkHistory(client, taskId, now, who, session.role, action, text);
    return { taskId, status: base.status, updatedAt: now, updatedBy: who };
  });
}

export async function startWork(payload, session) { return changeWork(payload, session, 'start'); }
export async function pauseWork(payload, session) { return changeWork(payload, session, 'pause'); }
export async function completeWork(payload, session) { return changeWork(payload, session, 'done'); }
export async function failWork(payload, session) { return changeWork(payload, session, 'fail'); }
export async function reopenWork(payload, session) { return changeWork(payload, session, 'reopen'); }

export async function getWorkHistory(payload, session) {
  if (!session || !session.role) throw authError('Silakan masuk terlebih dahulu.');
  const taskId = String(payload && payload.taskId || '').trim().slice(0, 200);
  if (!taskId) throw new Error('Task wajib dipilih.');
  if (session.role === 'runner') {
    const context = await workContext({ query }, taskId, payload && payload.tab);
    const assigned = context.assignment && String(context.assignment.ops_id || '').trim().toUpperCase() === String(session.opsId || '').trim().toUpperCase();
    const runnerArea = String(session.area || '').trim().toUpperCase();
    const staging = String(context.order.staging || '').trim().toUpperCase();
    const inArea = Boolean(runnerArea && staging && (staging === runnerArea || staging.indexOf(runnerArea) === 0));
    if (!assigned && !inArea) throw new Error('Task ini di luar area Anda dan bukan tugas dari PIC untuk Anda.');
  }
  const { rows } = await query(
    'select at, who, role, action, text from work_history where task_id = $1 order by id desc limit 100',
    [taskId]
  );
  return {
    taskId,
    history: rows.map((row) => ({
      at: String(row.at || ''),
      who: String(row.who || ''),
      role: String(row.role || ''),
      action: String(row.action || ''),
      text: String(row.text || '')
    }))
  };
}

function resolveCheckerName(suppliedName) {
  const name = normalizePersonName(suppliedName);
  return name || 'Tidak diketahui';
}

/** ---------- Login ---------- */

export async function loginRunner(payload) {
  const opsId = String(payload && payload.opsId || '').trim().toUpperCase().slice(0, 40);
  const name = normalizePersonName(payload && payload.name);
  if (!opsId || !name) throw new Error('Isi OPS ID dan nama terlebih dahulu.');
  const { rows } = await query('select ops_id, name, area, operators from petugas order by created_at, ops_id');
  const people = rows.map((row) => ({
    opsId: String(row.ops_id || '').trim(),
    name: String(row.name || '').trim(),
    area: String(row.area || '').trim().toUpperCase(),
    operators: Array.isArray(row.operators) ? row.operators : []
  })).filter((p) => p.opsId && p.name);
  const person = people.find((p) => p.opsId.toUpperCase() === opsId && p.name.toLowerCase() === name.toLowerCase());
  if (!person) throw new Error('OPS ID dan nama tidak cocok dengan tab Petugas. Periksa ejaan atau hubungi PIC.');
  if (!person.area) throw new Error('Staging Area runner belum diisi di tab Petugas. Hubungi PIC.');
  const session = { role: 'runner', opsId: person.opsId, name: person.name, area: person.area, operators: person.operators };
  return {
    token: await createSession(session),
    user: { role: 'runner', opsId: person.opsId, name: person.name, area: person.area, operators: person.operators }
  };
}

export async function loginPic(payload) {
  const supplied = String(payload && payload.password || '').slice(0, 200);
  if (!supplied) throw new Error('Isi password PIC terlebih dahulu.');
  const stored = String(process.env.PIC_PASSWORD || '');
  if (!stored) throw new Error('Password PIC belum diatur. Isi variabel PIC_PASSWORD di environment API.');
  const suppliedBuf = Buffer.from(supplied, 'utf8');
  const storedBuf = Buffer.from(stored, 'utf8');
  const sameLength = suppliedBuf.length === storedBuf.length;
  const matches = sameLength && crypto.timingSafeEqual(suppliedBuf, storedBuf);
  if (!matches) throw new Error('Password PIC salah.');
  const session = { role: 'pic', opsId: '', name: 'PIC Shift', area: '' };
  return { token: await createSession(session), user: { role: 'pic', opsId: '', name: session.name, area: '' } };
}

/** ---------- Dashboard ---------- */

export async function getDashboardAction(payload, session) {
  return getDashboard({ query }, payload, session);
}

/** ---------- Monitoring COT ---------- */

export async function getCotAction(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat melihat Monitoring COT.');
  return getCotMonitoring({ query }, payload);
}

/** Ambil data terbaru dari sheet Monitoring mandiri lalu simpan snapshot baru. */
export async function syncCotAction(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat memperbarui snapshot COT.');
  return syncCotFromSheets(process.env);
}

/** ---------- Checklist ---------- */

export async function setChecklist(payload, session) {
  const taskId = String(payload && payload.taskId || '').trim();
  const checked = payload && payload.checked;
  if (!taskId) throw new Error('Cache Order Task wajib diisi.');
  if (typeof checked !== 'boolean') throw new Error('Nilai checklist tidak valid.');

  return withTransaction(async (client) => {
    const order = await findOrderById(client, taskId, payload && payload.tab);
    if (!order) throw new Error('Task tidak ditemukan di data COT maupun data pelengkap. Muat ulang daftar task.');

    if (session && session.role === 'runner') {
      const runnerArea = String(session.area || '').trim().toUpperCase();
      const staging = String(order.staging || '').trim().toUpperCase();
      const inArea = Boolean(runnerArea && staging && (staging === runnerArea || staging.indexOf(runnerArea) === 0));
      const assignmentRows = await client.query('select ops_id from assignments where task_id = $1', [taskId]);
      const assigned = assignmentRows.rows[0];
      const assignedToRunner = Boolean(assigned && String(assigned.ops_id || '').trim().toUpperCase() === String(session.opsId || '').trim().toUpperCase());
      if (!inArea && !assignedToRunner) throw new Error('Task ini di luar area Anda dan bukan tugas dari PIC untuk Anda.');
    }

    const checker = session && session.role === 'runner' ? normalizePersonName(session.name) : resolveCheckerName(payload.checkerName);
    const now = formatNowWib(new Date());
    await setChecklistRow(client, taskId, checked, now, checker);
    if (checked) {
      await client.query(
        `insert into work_items (task_id, status, priority, updated_at, updated_by, completed_at, started_at)
         values ($1, 'selesai', 'Normal', $2, $3, $2, $2)
         on conflict (task_id) do update
         set status = 'selesai', updated_at = excluded.updated_at, updated_by = excluded.updated_by,
             completed_at = excluded.completed_at, pause_reason = '', fail_reason = ''`,
        [taskId, now, checker]
      );
    } else {
      await client.query(
        `update work_items set status = 'terbuka', completed_at = '', updated_at = $2, updated_by = $3
         where task_id = $1 and status = 'selesai'`,
        [taskId, now, checker]
      );
    }
    return { taskId, checked, updatedAt: now, checkedBy: checker };
  });
}

/** ---------- Impor CSV/XLSX (data pelengkap) ---------- */

export async function importCsv(payload, session) {
  if (!session || session.role !== 'pic') throw new Error('Hanya PIC yang dapat mengunggah CSV.');
  const rawFiles = Array.isArray(payload && payload.files) ? payload.files : null;
  let files;
  if (rawFiles) {
    files = rawFiles;
  } else {
    const filename = String(payload && payload.filename || 'cache-orders.csv')
      .replace(/[\\/:*?"<>|\u0000-\u001F]/g, '_').slice(0, 120);
    const content = payload && typeof payload.content === 'string' ? payload.content : '';
    if (!content.trim()) throw new Error('File kosong atau tidak terbaca.');
    files = [{ filename, content }];
  }
  if (!files.length) throw new Error('Pilih minimal satu file untuk diunggah.');
  let totalChars = 0;
  for (const file of files) {
    const content = file && typeof file.content === 'string' ? file.content : '';
    const base64 = file && typeof file.contentBase64 === 'string' ? file.contentBase64 : '';
    const name = String(file && file.filename || 'file');
    if (content.length > CONFIG.maxCsvChars) throw new Error(name + ': File terlalu besar. Maksimum 2 MB per file.');
    if (base64.length > CONFIG.maxCsvChars * 1.4) throw new Error(name + ': File terlalu besar. Maksimum 2 MB per file.');
    if (!content && !base64) throw new Error(name + ': File kosong atau tidak terbaca.');
    totalChars += content.length + base64.length;
  }
  if (totalChars > CONFIG.maxImportChars) throw new Error('Total file terlalu besar. Maksimum sekitar 3 MB per impor.');

  const importResult = parseImportFiles(files);
  const filename = importResult.files.map((item) => item.filename).join(' + ').slice(0, 300);
  const now = new Date();
  const applyH1 = shouldApplyH1(wibHhmm(now));
  const h1Date = applyH1 ? previousWibDate(now) : '';
  const importedAt = formatNowWib(now);

  await withTransaction(async (client) => {
    await client.query("delete from orders where source = 'csv'");
    const rows = importResult.rows;
    const chunkSize = 500;
    for (let offset = 0; offset < rows.length; offset += chunkSize) {
      const chunk = rows.slice(offset, offset + chunkSize);
      const values = [];
      const placeholders = [];
      chunk.forEach((record, index) => {
        const base = index * 13;
        placeholders.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11}, $${base + 12}, $${base + 13})`);
        values.push(
          'csv', record.id, record.total, record.binded, record.rts,
          record.staging, record.operator, record.createTime, record.completeTime,
          record.status, record.remark, offset + index, importedAt
        );
      });
      await client.query(
        `insert into orders (source, id, total, binded, rts, staging_area, operator, create_time, complete_time, status, task_remark, source_index, imported_at)
         values ${placeholders.join(', ')}`,
        values
      );
    }
    await client.query(
      'insert into import_log (imported_at, filename, rows_imported, h1_applied, h1_date) values ($1, $2, $3, $4, $5)',
      [importedAt, filename, rows.length, applyH1, h1Date]
    );
  });

  return {
    filename,
    rowsImported: importResult.rows.length,
    duplicateRowsSkipped: importResult.duplicateRowsSkipped,
    files: importResult.files,
    importedAt,
    h1Applied: applyH1,
    h1Date
  };
}

/** ---------- Tugas PIC: daftar task per staging ---------- */

export async function getStagingTasks(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat membagikan tugas.');
  const staging = String(payload && payload.stagingArea || '').trim().slice(0, 120);
  if (!staging) throw new Error('Pilih staging area terlebih dahulu.');
  const tab = normalizeCotTab(payload && payload.tab);
  const baseData = await loadBaseData({ query }, { tab });
  const checklist = baseData.checklistMap;
  const assignments = baseData.assignments;
  const key = normalizeStagingKey(staging);
  const tasks = baseData.allOrders
    .filter((order) => normalizeStagingKey(order.staging) === key && !isOrderChecked(checklist, order.id))
    .map((order) => {
      const assigned = assignments[order.id];
      const work = baseData.workMap && baseData.workMap[order.id];
      return {
        id: order.id,
        binded: order.binded,
        operator: order.operator,
        assignedTo: assigned ? assigned.name : '',
        opsId: assigned ? assigned.opsId : '',
        deadline: assigned ? assigned.deadline : '',
        priority: work && work.priority ? work.priority : (assigned && assigned.priority ? assigned.priority : 'Normal'),
        workStatus: work && work.status ? work.status : 'terbuka',
        workUpdatedBy: work && work.updatedBy ? work.updatedBy : ''
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id, 'id'));
  return { stagingArea: staging, tasks: tasks.slice(0, 500), truncated: tasks.length > 500 };
}

/** ---------- Tugas PIC: bagi tugas ke runner ---------- */

export async function assignTasks(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat membagikan tugas.');
  const staging = String(payload && payload.stagingArea || '').trim().slice(0, 120);
  if (!staging) throw new Error('Pilih staging area terlebih dahulu.');
  const mode = String(payload && payload.mode || 'Pilih sebagian').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 60) || 'Pilih sebagian';
  const deadline = normalizeDeadline(payload && payload.deadline);
  const priority = normalizePriority(payload && payload.priority);
  const groups = Array.isArray(payload && payload.groups) ? payload.groups : [];
  if (!groups.length) throw new Error('Tidak ada tugas yang dipilih.');

  const tab = normalizeCotTab(payload && payload.tab);
  const baseData = await loadBaseData({ query }, { tab });
  const petugas = baseData.petugas;
  const checklist = baseData.checklistMap;
  if (!petugas.length) throw new Error('Tab Petugas masih kosong. Tambah runner lewat menu PIC atau isi tab Petugas terlebih dahulu.');
  const byId = Object.create(null);
  baseData.allOrders.forEach((order) => { byId[order.id] = order; });
  const previousAssignments = baseData.assignments || Object.create(null);
  const stagingKey = normalizeStagingKey(staging);
  const historyStaging = stagingKey ? staging : '';
  const cleanGroups = [];
  const seenIds = Object.create(null);

  groups.forEach((group) => {
    const runnerName = normalizePersonName(group && group.runnerName);
    const runnerOpsId = String(group && group.runnerOpsId || '').trim().toUpperCase();
    const person = petugas.find((p) => {
      return runnerOpsId
        ? String(p.opsId || '').trim().toUpperCase() === runnerOpsId
        : String(p.name || '').trim().toLowerCase() === runnerName.toLowerCase();
    });
    if (!person) throw new Error('Runner tidak ditemukan di tab Petugas: ' + (runnerName || runnerOpsId || '-'));
    const ids = [];
    (Array.isArray(group && group.ids) ? group.ids : []).forEach((rawId) => {
      const id = String(rawId || '').trim();
      if (!id || seenIds[id]) return;
      const order = byId[id];
      if (!order) throw new Error('Task tidak ditemukan: ' + id);
      if (normalizeStagingKey(order.staging) !== stagingKey) throw new Error('Task ' + id + ' tidak ada di staging ' + staging + '.');
      if (isOrderChecked(checklist, id)) throw new Error('Task ' + id + ' sudah selesai dan tidak bisa dibagikan.');
      seenIds[id] = true;
      ids.push(id);
    });
    if (ids.length) cleanGroups.push({ name: person.name, opsId: person.opsId, ids });
  });
  if (!cleanGroups.length) throw new Error('Centang minimal satu task.');

  const now = formatNowWib(new Date());
  const assignmentRows = [];
  const workHistoryRows = [];
  cleanGroups.forEach((group) => {
    const baseText = (deadline ? ' · batas ' + deadline : '') + (priority === 'Tinggi' ? ' · prioritas tinggi' : '');
    group.ids.forEach((id) => {
      const previous = previousAssignments[id];
      const reassigned = Boolean(previous && previous.name && String(previous.opsId || '').trim().toUpperCase() !== String(group.opsId || '').trim().toUpperCase());
      const action = reassigned ? 'reassign' : 'assign';
      const assignText = reassigned
        ? 'Alih tugas dari ' + previous.name + ' ke ' + group.name + baseText
        : 'Membagikan tugas ke ' + group.name + baseText;
      assignmentRows.push([id, group.opsId, group.name, deadline, priority, session.name, now]);
      workHistoryRows.push([id, now, session.name, 'pic', action, assignText]);
    });
  });

  await withTransaction(async (client) => {
    // Satu query upsert untuk banyak task (dibagi per 500 baris) — jauh lebih cepat dari insert satu per satu.
    const chunkSize = 500;
    for (let offset = 0; offset < assignmentRows.length; offset += chunkSize) {
      const chunk = assignmentRows.slice(offset, offset + chunkSize);
      const values = [];
      const placeholders = [];
      chunk.forEach((row, index) => {
        const base = index * 7;
        placeholders.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`);
        values.push(row[0], row[1], row[2], row[3], row[4], row[5], row[6]);
      });
      await client.query(
        `insert into assignments (task_id, ops_id, runner_name, deadline, priority, assigned_by, assigned_at)
         values ${placeholders.join(', ')}
         on conflict (task_id) do update
         set ops_id = excluded.ops_id, runner_name = excluded.runner_name, deadline = excluded.deadline,
             priority = excluded.priority, assigned_by = excluded.assigned_by, assigned_at = excluded.assigned_at`,
        values
      );
    }

    // Riwayat pekerjaan: catat pembagian tugas per task.
    for (let offset = 0; offset < workHistoryRows.length; offset += chunkSize) {
      const chunk = workHistoryRows.slice(offset, offset + chunkSize);
      const whValues = [];
      const whPlaceholders = chunk.map((row, index) => {
        const base = index * 6;
        whValues.push(row[0], row[1], row[2], row[3], row[4], row[5]);
        return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`;
      });
      await client.query(
        `insert into work_history (task_id, at, who, role, action, text) values ${whPlaceholders.join(', ')}`,
        whValues
      );
    }

    // Satu query untuk semua baris history.
    const historyValues = [];
    const historyPlaceholders = cleanGroups.map((group, index) => {
      const base = index * 9;
      historyValues.push(now, session.name, historyStaging, group.name, group.ids.length, mode, deadline, group.ids.join(', '), group.opsId);
      return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9})`;
    });
    await client.query(
      `insert into history (time, by_name, staging_area, runner_name, task_count, mode, deadline, task_ids, ops_id)
       values ${historyPlaceholders.join(', ')}`,
      historyValues
    );
  });

  return {
    stagingArea: staging,
    deadline,
    mode,
    assigned: cleanGroups.reduce((sum, group) => sum + group.ids.length, 0),
    groups: cleanGroups.map((group) => ({ runner: group.name, opsId: group.opsId, count: group.ids.length }))
  };
}

/**
 * Tugas PIC: bagi semua task terbuka di beberapa staging sekaligus.
 * Satu kali baca data, satu transaksi tulis (semua berhasil atau tidak ada yang tersimpan),
 * lalu kembalikan data dashboard terbaru agar frontend tidak perlu memuat ulang.
 */
export async function assignStagingTasks(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat membagikan tugas.');
  const tab = normalizeCotTab(payload && payload.tab);
  const rawAreas = Array.isArray(payload && payload.stagingAreas) ? payload.stagingAreas : [];
  const areas = [];
  const areaKeys = Object.create(null);
  rawAreas.forEach((value) => {
    const name = String(value || '').trim().slice(0, 120);
    if (!name) return;
    const key = normalizeStagingKey(name);
    if (areaKeys[key]) return;
    areaKeys[key] = true;
    areas.push(name);
  });
  if (!areas.length) throw new Error('Centang minimal satu staging.');
  const mode = String(payload && payload.mode || 'Checklist staging').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 60) || 'Checklist staging';
  const deadline = normalizeDeadline(payload && payload.deadline);
  const priority = normalizePriority(payload && payload.priority);
  const runnerName = normalizePersonName(payload && payload.runnerName);
  const runnerOpsId = String(payload && payload.runnerOpsId || '').trim().toUpperCase();

  const baseData = await loadBaseData({ query }, { tab });
  const petugas = baseData.petugas;
  const checklist = baseData.checklistMap;
  if (!petugas.length) throw new Error('Tab Petugas masih kosong. Tambah runner lewat menu PIC atau isi tab Petugas terlebih dahulu.');
  const person = petugas.find((p) => {
    return runnerOpsId
      ? String(p.opsId || '').trim().toUpperCase() === runnerOpsId
      : String(p.name || '').trim().toLowerCase() === runnerName.toLowerCase();
  });
  if (!person) throw new Error('Runner tidak ditemukan di tab Petugas: ' + (runnerName || runnerOpsId || '-'));

  // Pilih task terbuka per staging yang diminta, aturan sama dengan getStagingTasks (id urut, maksimum 500 per staging).
  const openByStaging = Object.create(null);
  baseData.allOrders.forEach((order) => {
    const key = normalizeStagingKey(order.staging);
    if (!areaKeys[key]) return;
    if (isOrderChecked(checklist, order.id)) return;
    if (!openByStaging[key]) openByStaging[key] = [];
    openByStaging[key].push(order.id);
  });

  const now = formatNowWib(new Date());
  const assignmentRows = [];
  const historyGroups = [];
  const skipped = [];
  const assignText = 'Membagikan tugas ke ' + person.name + (deadline ? ' · batas ' + deadline : '') + (priority === 'Tinggi' ? ' · prioritas tinggi' : '');
  const workHistoryRows = [];
  areas.forEach((area) => {
    const key = normalizeStagingKey(area);
    const ids = (openByStaging[key] || []).slice().sort((a, b) => a.localeCompare(b, 'id')).slice(0, 500);
    if (!ids.length) { skipped.push(area); return; }
    historyGroups.push({ area, historyArea: key ? area : '', ids });
    ids.forEach((id) => {
      assignmentRows.push([id, person.opsId, person.name, deadline, priority, session.name, now]);
      workHistoryRows.push([id, now, session.name, 'pic', 'assign', assignText]);
    });
  });

  if (assignmentRows.length) {
    await withTransaction(async (client) => {
      const chunkSize = 500;
      for (let offset = 0; offset < assignmentRows.length; offset += chunkSize) {
        const chunk = assignmentRows.slice(offset, offset + chunkSize);
        const values = [];
        const placeholders = [];
        chunk.forEach((row, index) => {
          const base = index * 7;
          placeholders.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`);
          values.push(row[0], row[1], row[2], row[3], row[4], row[5], row[6]);
        });
        await client.query(
          `insert into assignments (task_id, ops_id, runner_name, deadline, priority, assigned_by, assigned_at)
           values ${placeholders.join(', ')}
           on conflict (task_id) do update
           set ops_id = excluded.ops_id, runner_name = excluded.runner_name, deadline = excluded.deadline,
               priority = excluded.priority, assigned_by = excluded.assigned_by, assigned_at = excluded.assigned_at`,
          values
        );
      }

      for (let offset = 0; offset < workHistoryRows.length; offset += chunkSize) {
        const chunk = workHistoryRows.slice(offset, offset + chunkSize);
        const whValues = [];
        const whPlaceholders = chunk.map((row, index) => {
          const base = index * 6;
          whValues.push(row[0], row[1], row[2], row[3], row[4], row[5]);
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`;
        });
        await client.query(
          `insert into work_history (task_id, at, who, role, action, text) values ${whPlaceholders.join(', ')}`,
          whValues
        );
      }

      // Satu baris history per staging, sama seperti assignTasks per staging.
      for (let offset = 0; offset < historyGroups.length; offset += chunkSize) {
        const chunk = historyGroups.slice(offset, offset + chunkSize);
        const historyValues = [];
        const historyPlaceholders = chunk.map((group, index) => {
          const base = index * 9;
          historyValues.push(now, session.name, group.historyArea, person.name, group.ids.length, mode, deadline, group.ids.join(', '), person.opsId);
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9})`;
        });
        await client.query(
          `insert into history (time, by_name, staging_area, runner_name, task_count, mode, deadline, task_ids, ops_id)
           values ${historyPlaceholders.join(', ')}`,
          historyValues
        );
      }
    });
  }

  const dashboardRequest = payload && payload.dashboard && typeof payload.dashboard === 'object' ? payload.dashboard : {};
  dashboardRequest.tab = tab;
  const dashboard = await getDashboard({ query }, dashboardRequest, session);

  return {
    deadline,
    mode,
    assigned: assignmentRows.length,
    done: historyGroups.map((group) => group.area),
    skipped,
    runner: { name: person.name, opsId: person.opsId },
    dashboard
  };
}

/**
 * Arah 3: bagi otomatis task antre (belum ditugaskan) di staging terpilih.
 * Aturan: runner dicocokkan dengan area staging dan keahlian operator, lalu
 * dipilih yang beban Binded-nya paling ringan. Beban dihitung ulang tiap task.
 */
export async function autoAssignStaging(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat membagikan tugas.');
  const tab = normalizeCotTab(payload && payload.tab);
  const rawAreas = Array.isArray(payload && payload.stagingAreas) ? payload.stagingAreas : [];
  const areas = [];
  const areaKeys = Object.create(null);
  rawAreas.forEach((value) => {
    const name = String(value || '').trim().slice(0, 120);
    if (!name) return;
    const key = normalizeStagingKey(name);
    if (areaKeys[key]) return;
    areaKeys[key] = true;
    areas.push(name);
  });
  const rawTaskIds = Array.isArray(payload && payload.taskIds) ? payload.taskIds : [];
  const taskIds = [];
  const taskIdKeys = Object.create(null);
  rawTaskIds.forEach((value) => {
    const id = String(value || '').trim().slice(0, 200);
    if (!id || taskIdKeys[id]) return;
    taskIdKeys[id] = true;
    taskIds.push(id);
  });
  if (!areas.length && !taskIds.length) throw new Error('Centang minimal satu staging.');
  const mode = String(payload && payload.mode || 'Bagi otomatis').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 60) || 'Bagi otomatis';
  const deadline = normalizeDeadline(payload && payload.deadline);
  const priority = normalizePriority(payload && payload.priority);

  const baseData = await loadBaseData({ query }, { tab });
  const petugas = baseData.petugas;
  const checklist = baseData.checklistMap;
  const assignments = baseData.assignments;
  if (!petugas.length) throw new Error('Tab Petugas masih kosong. Tambah runner lewat menu PIC atau isi tab Petugas terlebih dahulu.');
  const merged = { allOrders: baseData.allOrders };

  // Pilih task antre: belum selesai (checklist) dan belum ditugaskan ke runner.
  const selected = [];
  if (taskIds.length) {
    const byId = Object.create(null);
    merged.allOrders.forEach((order) => { byId[order.id] = order; });
    taskIds.forEach((id) => {
      const order = byId[id];
      if (!order) throw new Error('Task tidak ditemukan: ' + id);
      if (isOrderChecked(checklist, id)) throw new Error('Task ' + id + ' sudah selesai dan tidak bisa dibagikan.');
      const assigned = assignments[id];
      if (assigned && assigned.opsId) return;
      selected.push(order);
    });
  } else {
    merged.allOrders.forEach((order) => {
      const key = normalizeStagingKey(order.staging);
      if (!areaKeys[key]) return;
      if (isOrderChecked(checklist, order.id)) return;
      const assigned = assignments[order.id];
      if (assigned && assigned.opsId) return;
      selected.push(order);
    });
  }
  const tasks = selected.slice().sort((a, b) => (Number(b.binded || 0) - Number(a.binded || 0)) || String(a.id).localeCompare(String(b.id), 'id'));

  // Beban awal tiap runner = total Binded task terbuka yang sudah ditugaskan kepadanya.
  const loadMap = Object.create(null);
  merged.allOrders.forEach((order) => {
    if (isOrderChecked(checklist, order.id)) return;
    const assigned = assignments[order.id];
    if (!assigned || !assigned.opsId) return;
    const key = String(assigned.opsId).trim().toUpperCase();
    loadMap[key] = (loadMap[key] || 0) + Number(order.binded || 0);
  });

  const matchesArea = (person, staging) => {
    const s = String(staging || '').trim().toUpperCase();
    const a = String(person.area || '').trim().toUpperCase();
    return Boolean(a && s && (s === a || s.indexOf(a) === 0));
  };
  const matchesOperator = (person, operator) => {
    const op = String(operator || '').trim().toLowerCase();
    if (!op) return false;
    return (person.operators || []).some((value) => String(value || '').trim().toLowerCase() === op);
  };
  const poolFor = (order) => {
    const skill = petugas.filter((person) => matchesOperator(person, order.operator));
    const area = petugas.filter((person) => matchesArea(person, order.staging));
    const pool = [];
    const seen = Object.create(null);
    skill.concat(area).forEach((person) => {
      const key = String(person.opsId || '').trim().toUpperCase();
      if (!key || seen[key]) return;
      seen[key] = true;
      pool.push(person);
    });
    const list = pool.length ? pool : petugas.slice();
    return list.sort((a, b) => {
      const la = loadMap[String(a.opsId || '').trim().toUpperCase()] || 0;
      const lb = loadMap[String(b.opsId || '').trim().toUpperCase()] || 0;
      return (la - lb) || String(a.name || '').localeCompare(String(b.name || ''), 'id');
    });
  };

  const now = formatNowWib(new Date());
  const assignmentRows = [];
  const workHistoryRows = [];
  const log = [];
  tasks.forEach((order) => {
    const runner = poolFor(order)[0];
    const loadKey = String(runner.opsId || '').trim().toUpperCase();
    const binded = Number(order.binded || 0);
    const nextLoad = (loadMap[loadKey] || 0) + binded;
    loadMap[loadKey] = nextLoad;
    assignmentRows.push([order.id, runner.opsId, runner.name, deadline, priority, session.name, now]);
    const assignText = 'Membagikan tugas otomatis ke ' + runner.name + (runner.area ? ' (area ' + runner.area + ')' : '') + (deadline ? ' · batas ' + deadline : '') + (priority === 'Tinggi' ? ' · prioritas tinggi' : '');
    workHistoryRows.push([order.id, now, session.name, 'pic', 'assign', assignText]);
    log.push({
      taskId: order.id,
      staging: order.staging,
      operator: order.operator,
      binded,
      runnerName: runner.name,
      runnerOpsId: runner.opsId,
      runnerArea: runner.area || '',
      loadAfter: nextLoad
    });
  });

  if (assignmentRows.length) {
    // Riwayat tugas: satu baris per staging + runner, seperti assignStagingTasks.
    const historyMap = new Map();
    log.forEach((item) => {
      const key = String(item.staging || '').toLowerCase() + '|' + String(item.runnerOpsId || '').toUpperCase();
      if (!historyMap.has(key)) {
        historyMap.set(key, { area: item.staging, runner: item.runnerName, opsId: item.runnerOpsId, ids: [] });
      }
      historyMap.get(key).ids.push(item.taskId);
    });
    const historyGroups = [...historyMap.values()];

    await withTransaction(async (client) => {
      const chunkSize = 500;
      for (let offset = 0; offset < assignmentRows.length; offset += chunkSize) {
        const chunk = assignmentRows.slice(offset, offset + chunkSize);
        const values = [];
        const placeholders = [];
        chunk.forEach((row, index) => {
          const base = index * 7;
          placeholders.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`);
          values.push(row[0], row[1], row[2], row[3], row[4], row[5], row[6]);
        });
        await client.query(
          `insert into assignments (task_id, ops_id, runner_name, deadline, priority, assigned_by, assigned_at)
           values ${placeholders.join(', ')}
           on conflict (task_id) do update
           set ops_id = excluded.ops_id, runner_name = excluded.runner_name, deadline = excluded.deadline,
               priority = excluded.priority, assigned_by = excluded.assigned_by, assigned_at = excluded.assigned_at`,
          values
        );
      }

      for (let offset = 0; offset < workHistoryRows.length; offset += chunkSize) {
        const chunk = workHistoryRows.slice(offset, offset + chunkSize);
        const whValues = [];
        const whPlaceholders = chunk.map((row, index) => {
          const base = index * 6;
          whValues.push(row[0], row[1], row[2], row[3], row[4], row[5]);
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`;
        });
        await client.query(
          `insert into work_history (task_id, at, who, role, action, text) values ${whPlaceholders.join(', ')}`,
          whValues
        );
      }

      for (let offset = 0; offset < historyGroups.length; offset += chunkSize) {
        const chunk = historyGroups.slice(offset, offset + chunkSize);
        const historyValues = [];
        const historyPlaceholders = chunk.map((group, index) => {
          const base = index * 9;
          historyValues.push(now, session.name, group.area, group.runner, group.ids.length, mode, deadline, group.ids.join(', '), group.opsId);
          return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9})`;
        });
        await client.query(
          `insert into history (time, by_name, staging_area, runner_name, task_count, mode, deadline, task_ids, ops_id)
           values ${historyPlaceholders.join(', ')}`,
          historyValues
        );
      }
    });
  }

  const dashboardRequest = payload && payload.dashboard && typeof payload.dashboard === 'object' ? payload.dashboard : {};
  dashboardRequest.tab = tab;
  const dashboard = await getDashboard({ query }, dashboardRequest, session);

  return {
    assigned: assignmentRows.length,
    stagingAreas: areas,
    deadline,
    priority,
    mode,
    log,
    dashboard
  };
}

/** ---------- Lepas tugas & serah terima antar-runner (khusus PIC) ---------- */

export async function unassignTask(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat melepas tugas.');
  const taskId = String(payload && payload.taskId || '').trim().slice(0, 200);
  if (!taskId) throw new Error('Task wajib dipilih.');
  const now = formatNowWib(new Date());
  return withTransaction(async (client) => {
    const { rows } = await client.query('select task_id, ops_id, runner_name from assignments where task_id = $1', [taskId]);
    const current = rows[0];
    if (!current) throw new Error('Task ini belum ditugaskan.');
    await client.query('delete from assignments where task_id = $1', [taskId]);
    await client.query(
      'insert into work_history (task_id, at, who, role, action, text) values ($1, $2, $3, $4, $5, $6)',
      [taskId, now, session.name, 'pic', 'unassign', 'Melepas tugas dari ' + (current.runner_name || current.ops_id || '—')]
    );
    return { taskId, released: current.runner_name || current.ops_id || '' };
  });
}

export async function handoverTask(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat memindahkan tugas antar-runner.');
  const taskId = String(payload && payload.taskId || '').trim().slice(0, 200);
  if (!taskId) throw new Error('Task wajib dipilih.');
  const reason = normalizePersonName(payload && payload.reason).slice(0, 160);
  if (!reason) throw new Error('Isi alasan serah terima.');
  const deadline = normalizeDeadline(payload && payload.deadline);
  const priority = normalizePriority(payload && payload.priority);
  const runnerName = normalizePersonName(payload && payload.runnerName);
  const runnerOpsId = String(payload && payload.runnerOpsId || '').trim().toUpperCase();
  const baseData = await loadBaseData({ query }, { tab: normalizeCotTab(payload && payload.tab) });
  const person = (baseData.petugas || []).find((p) => (runnerOpsId
    ? String(p.opsId || '').trim().toUpperCase() === runnerOpsId
    : String(p.name || '').trim().toLowerCase() === runnerName.toLowerCase()));
  if (!person) throw new Error('Runner tujuan tidak ditemukan di tab Petugas.');
  const now = formatNowWib(new Date());
  return withTransaction(async (client) => {
    const { rows } = await client.query('select task_id, ops_id, runner_name, deadline, priority from assignments where task_id = $1', [taskId]);
    const current = rows[0];
    if (!current) throw new Error('Task ini belum ditugaskan. Tugaskan dulu ke runner.');
    if (String(current.ops_id || '').trim().toUpperCase() === String(person.opsId || '').trim().toUpperCase()) {
      throw new Error('Task ini sudah dipegang ' + person.name + '.');
    }
    await client.query(
      `update assignments set ops_id = $2, runner_name = $3, deadline = $4, priority = $5, assigned_by = $6, assigned_at = $7 where task_id = $1`,
      [taskId, person.opsId, person.name, deadline || current.deadline || '', priority || current.priority || 'Normal', session.name, now]
    );
    const text = 'Serah terima dari ' + (current.runner_name || current.ops_id || '—') + ' ke ' + person.name + ' · alasan: ' + reason;
    await client.query(
      'insert into work_history (task_id, at, who, role, action, text) values ($1, $2, $3, $4, $5, $6)',
      [taskId, now, session.name, 'pic', 'handover', text]
    );
    return { taskId, from: current.runner_name || '', to: person.name, reason };
  });
}

/** ---------- Bukti kerja runner (foto bukti saat CO selesai), khusus PIC ---------- */

const EVIDENCE_LIMIT = 50;

export async function getEvidence(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat melihat bukti pekerjaan.');
  const tab = normalizeCotTab(payload && payload.tab);
  const baseData = await loadBaseData({ query }, { tab });
  const { rows } = await query(
    `select task_id, evidence_note, completed_at
     from work_items
     where status = 'selesai' and evidence_photo <> ''
     order by completed_at desc, updated_at desc
     limit $1`,
    [EVIDENCE_LIMIT + 1]
  );
  const orderMap = new Map();
  (baseData.allOrders || []).forEach((order) => {
    if (order && order.id) orderMap.set(String(order.id).toUpperCase(), order);
  });
  const items = rows.slice(0, EVIDENCE_LIMIT).map((row) => {
    const id = String(row.task_id || '').trim();
    const order = orderMap.get(id.toUpperCase()) || null;
    const assignment = (baseData.assignments && baseData.assignments[id]) || null;
    return {
      taskId: id,
      staging: order ? order.staging : '',
      operator: order ? order.operator : '',
      binded: order ? Number(order.binded || 0) : 0,
      runner: assignment ? assignment.name : '',
      completedAt: normalizeWibTimestampText(row.completed_at),
      note: String(row.evidence_note || '').trim()
    };
  });
  return { items, truncated: rows.length > EVIDENCE_LIMIT };
}

export async function getEvidencePhoto(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat melihat bukti pekerjaan.');
  const taskId = String(payload && payload.taskId || '').trim().slice(0, 200);
  if (!taskId) throw new Error('Task wajib dipilih.');
  const { rows } = await query('select evidence_photo from work_items where task_id = $1', [taskId]);
  const photo = rows[0] ? String(rows[0].evidence_photo || '') : '';
  if (!photo) throw new Error('Foto bukti tidak ditemukan untuk task ini.');
  return { photo };
}

/** ---------- Petugas (daftar runner) ---------- */

export async function savePetugas(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat mengubah daftar runner.');
  const opsId = String(payload && payload.opsId || '').trim().slice(0, 40);
  const name = normalizePersonName(payload && payload.name);
  const area = String(payload && payload.area || '').trim().toUpperCase().slice(0, 40);
  const picList = splitOperators(payload && payload.pic).map((part) => part.slice(0, 60));
  const originalOpsId = String(payload && payload.originalOpsId || '').trim().slice(0, 40);
  if (!opsId) throw new Error('Isi OPS ID runner.');
  if (!name) throw new Error('Isi nama runner.');
  if (!area) throw new Error('Isi staging area runner.');

  return withTransaction(async (client) => {
    const key = opsId.toUpperCase();
    const originalKey = originalOpsId.toUpperCase();
    const { rows } = await client.query('select ops_id from petugas');
    let hasOriginal = false;
    let duplicate = false;
    rows.forEach((row) => {
      const rowKey = String(row.ops_id || '').trim().toUpperCase();
      if (!rowKey) return;
      if (originalKey && rowKey === originalKey) hasOriginal = true;
      if (rowKey === key && rowKey !== originalKey) duplicate = true;
    });
    if (duplicate) throw new Error('OPS ID ' + opsId + ' sudah ada di tab Petugas.');
    if (originalKey && !hasOriginal) throw new Error('Runner dengan OPS ID ' + originalOpsId + ' tidak ditemukan.');

    const now = formatNowWib(new Date());
    if (hasOriginal) {
      await client.query(
        'update petugas set ops_id = $1, name = $2, area = $3, operators = $4, updated_at = $5 where upper(ops_id) = upper($6)',
        [opsId, name, area, picList, now, originalOpsId]
      );
    } else {
      await client.query(
        'insert into petugas (ops_id, name, area, operators, created_at, updated_at) values ($1, $2, $3, $4, $5, $6)',
        [opsId, name, area, picList, now, now]
      );
    }
    return { person: { opsId, name, area, pic: picList } };
  });
}

export async function deletePetugas(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat mengubah daftar runner.');
  const opsId = String(payload && payload.opsId || '').trim().slice(0, 40);
  if (!opsId) throw new Error('Pilih runner yang akan dihapus.');
  const result = await query('delete from petugas where upper(ops_id) = upper($1)', [opsId]);
  if (!result.rowCount) throw new Error('Runner dengan OPS ID ' + opsId + ' tidak ditemukan.');
  return { deleted: opsId };
}

/** ---------- Pembersihan data (khusus PIC) ---------- */

async function saveCleanupLog(client, at, by, kind, rowsRemoved, detail) {
  const { rows } = await client.query(
    'insert into cleanup_log (at, by_name, kind, rows_removed, detail) values ($1, $2, $3, $4, $5) returning id',
    [at, by, kind, rowsRemoved, detail]
  );
  return { id: Number(rows[0].id), at, by, kind, rows: rowsRemoved, detail };
}

function cleanupIdSample(ids) {
  const sample = ids.slice(0, 10).join(', ');
  return ids.length > 10 ? sample + ', …' : sample;
}

/** Hapus semua baris checklist berstatus Done dan buka lagi status pekerjaannya. */
export async function clearDoneChecklist(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat membersihkan checklist Done.');
  const who = normalizePersonName(session.name) || 'PIC';
  return withTransaction(async (client) => {
    const done = await client.query('select task_id from checklist where checked = true order by task_id');
    const ids = done.rows.map((row) => String(row.task_id || '').trim()).filter(Boolean);
    if (!ids.length) return { removed: 0, log: null };
    const now = formatNowWib(new Date());
    await client.query('delete from checklist where checked = true');
    await client.query(
      `update work_items set status = 'terbuka', completed_at = '', updated_at = $2, updated_by = $3
       where status = 'selesai' and task_id = any($1::text[])`,
      [ids, now, who]
    );
    const detail = 'Checklist Done dibersihkan: ' + ids.length + ' task (' + cleanupIdSample(ids) + ')';
    const log = await saveCleanupLog(client, now, who, 'checklist_done', ids.length, detail);
    return { removed: ids.length, log };
  });
}

/** Hapus semua data impor CSV/XLSX (orders source='csv') beserta log impornya. Data COT dan manual tetap ada. */
export async function clearImportedOrders(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat menghapus data impor.');
  const who = normalizePersonName(session.name) || 'PIC';
  return withTransaction(async (client) => {
    const before = await client.query("select count(*)::int as total from orders where source = 'csv'");
    const total = Number(before.rows[0] && before.rows[0].total || 0);
    const logBefore = await client.query('select count(*)::int as total, max(filename) as filename from import_log');
    const imporLogCount = Number(logBefore.rows[0] && logBefore.rows[0].total || 0);
    if (!total && !imporLogCount) return { removed: 0, log: null };
    const now = formatNowWib(new Date());
    if (total) await client.query("delete from orders where source = 'csv'");
    if (imporLogCount) await client.query('delete from import_log');
    const filename = String(logBefore.rows[0] && logBefore.rows[0].filename || '').trim();
    const detail = 'Data impor dihapus: ' + total + ' task pelengkap' +
      (imporLogCount ? ' · ' + imporLogCount + ' catatan impor' : '') +
      (filename ? ' (file terakhir: ' + filename.slice(0, 120) + ')' : '');
    const log = await saveCleanupLog(client, now, who, 'imported_orders', total, detail);
    return { removed: total, importLogsRemoved: imporLogCount, log };
  });
}

/** Hapus semua riwayat pembagian tugas (tab Riwayat tugas). Riwayat pekerjaan per task tetap ada. */
export async function clearHistory(payload, session) {
  if (!session || session.role !== 'pic') throw authError('Hanya PIC yang dapat membersihkan riwayat tugas.');
  const who = normalizePersonName(session.name) || 'PIC';
  return withTransaction(async (client) => {
    const before = await client.query('select count(*)::int as total from history');
    const total = Number(before.rows[0] && before.rows[0].total || 0);
    if (!total) return { removed: 0, log: null };
    const now = formatNowWib(new Date());
    await client.query('delete from history');
    const detail = 'Riwayat pembagian tugas dibersihkan: ' + total + ' catatan';
    const log = await saveCleanupLog(client, now, who, 'history', total, detail);
    return { removed: total, log };
  });
}
