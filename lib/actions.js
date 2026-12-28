import crypto from 'node:crypto';
import { CONFIG } from './config.js';
import { query, withTransaction } from './db.js';
import { authError, createSession } from './auth.js';
import { parseAndValidateCsv } from './csv.js';
import { getDashboard } from './dashboard.js';
import {
  loadAssignments, loadChecklistMap, loadOrders, loadPetugas, mergeManualOrders, splitOperators
} from './store.js';
import {
  formatNowWib, previousWibDate, shouldApplyH1, wibHhmm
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

/** ---------- Checklist ---------- */

export async function setChecklist(payload, session) {
  const taskId = String(payload && payload.taskId || '').trim();
  const checked = payload && payload.checked;
  if (!taskId) throw new Error('Cache Order Task wajib diisi.');
  if (typeof checked !== 'boolean') throw new Error('Nilai checklist tidak valid.');

  return withTransaction(async (client) => {
    const { rows } = await client.query(
      'select id, staging_area from orders where id = $1 order by source limit 1',
      [taskId]
    );
    const order = rows[0];
    if (!order) throw new Error('Task tidak ditemukan di CacheOrders maupun ManualOrders. Muat ulang daftar task.');

    if (session && session.role === 'runner') {
      const runnerArea = String(session.area || '').trim().toUpperCase();
      const staging = String(order.staging_area || '').trim().toUpperCase();
      const inArea = Boolean(runnerArea && staging && (staging === runnerArea || staging.indexOf(runnerArea) === 0));
      const assignmentRows = await client.query('select ops_id from assignments where task_id = $1', [taskId]);
      const assigned = assignmentRows.rows[0];
      const assignedToRunner = Boolean(assigned && String(assigned.ops_id || '').trim().toUpperCase() === String(session.opsId || '').trim().toUpperCase());
      if (!inArea && !assignedToRunner) throw new Error('Task ini di luar area Anda dan bukan tugas dari PIC untuk Anda.');
    }

    const checker = session && session.role === 'runner' ? normalizePersonName(session.name) : resolveCheckerName(payload.checkerName);
    const now = formatNowWib(new Date());
    await client.query(
      `insert into checklist (task_id, checked, updated_at, checked_by) values ($1, $2, $3, $4)
       on conflict (task_id) do update
       set checked = excluded.checked, updated_at = excluded.updated_at, checked_by = excluded.checked_by`,
      [taskId, checked, now, checker]
    );
    return { taskId, checked, updatedAt: now, checkedBy: checker };
  });
}

/** ---------- Impor CSV ---------- */

export async function importCsv(payload, session) {
  if (!session || session.role !== 'pic') throw new Error('Hanya PIC yang dapat mengunggah CSV.');
  const filename = String(payload && payload.filename || 'cache-orders.csv')
    .replace(/[\\/:*?"<>|\u0000-\u001F]/g, '_').slice(0, 120);
  let csvText = payload && typeof payload.content === 'string' ? payload.content : '';
  if (!csvText) throw new Error('File CSV kosong atau tidak terbaca.');
  if (csvText.length > CONFIG.maxCsvChars) throw new Error('CSV terlalu besar. Maksimum file sekitar 2 MB.');
  csvText = csvText.replace(/^\uFEFF/, '');

  const importResult = parseAndValidateCsv(csvText);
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
  const [orders, checklist, assignments] = await Promise.all([
    loadOrders({ query }),
    loadChecklistMap({ query }),
    loadAssignments({ query })
  ]);
  const merged = mergeManualOrders(orders.csvOrders, orders.manualOrders);
  const key = staging.toLowerCase();
  const tasks = merged.allOrders
    .filter((order) => String(order.staging || '').trim().toLowerCase() === key && !isOrderChecked(checklist, order.id))
    .map((order) => {
      const assigned = assignments[order.id];
      return {
        id: order.id,
        binded: order.binded,
        operator: order.operator,
        assignedTo: assigned ? assigned.name : '',
        opsId: assigned ? assigned.opsId : '',
        deadline: assigned ? assigned.deadline : ''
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
  const groups = Array.isArray(payload && payload.groups) ? payload.groups : [];
  if (!groups.length) throw new Error('Tidak ada tugas yang dipilih.');

  // Data referensi dibaca paralel di luar transaksi agar tidak menambah round-trip berurutan ke database.
  const [petugas, orders, checklist] = await Promise.all([
    loadPetugas({ query }),
    loadOrders({ query }),
    loadChecklistMap({ query })
  ]);
  if (!petugas.length) throw new Error('Tab Petugas masih kosong. Tambah runner lewat menu PIC atau isi tab Petugas terlebih dahulu.');
  const merged = mergeManualOrders(orders.csvOrders, orders.manualOrders);
  const byId = Object.create(null);
  merged.allOrders.forEach((order) => { byId[order.id] = order; });
  const stagingKey = staging.toLowerCase();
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
      if (String(order.staging || '').trim().toLowerCase() !== stagingKey) throw new Error('Task ' + id + ' tidak ada di staging ' + staging + '.');
      if (isOrderChecked(checklist, id)) throw new Error('Task ' + id + ' sudah selesai dan tidak bisa dibagikan.');
      seenIds[id] = true;
      ids.push(id);
    });
    if (ids.length) cleanGroups.push({ name: person.name, opsId: person.opsId, ids });
  });
  if (!cleanGroups.length) throw new Error('Centang minimal satu task.');

  const now = formatNowWib(new Date());
  const assignmentRows = [];
  cleanGroups.forEach((group) => {
    group.ids.forEach((id) => assignmentRows.push([id, group.opsId, group.name, deadline, session.name, now]));
  });

  await withTransaction(async (client) => {
    // Satu query upsert untuk banyak task (dibagi per 500 baris) — jauh lebih cepat dari insert satu per satu.
    const chunkSize = 500;
    for (let offset = 0; offset < assignmentRows.length; offset += chunkSize) {
      const chunk = assignmentRows.slice(offset, offset + chunkSize);
      const values = [];
      const placeholders = [];
      chunk.forEach((row, index) => {
        const base = index * 6;
        placeholders.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`);
        values.push(row[0], row[1], row[2], row[3], row[4], row[5]);
      });
      await client.query(
        `insert into assignments (task_id, ops_id, runner_name, deadline, assigned_by, assigned_at)
         values ${placeholders.join(', ')}
         on conflict (task_id) do update
         set ops_id = excluded.ops_id, runner_name = excluded.runner_name, deadline = excluded.deadline,
             assigned_by = excluded.assigned_by, assigned_at = excluded.assigned_at`,
        values
      );
    }

    // Satu query untuk semua baris history.
    const historyValues = [];
    const historyPlaceholders = cleanGroups.map((group, index) => {
      const base = index * 9;
      historyValues.push(now, session.name, staging, group.name, group.ids.length, mode, deadline, group.ids.join(', '), group.opsId);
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
  const rawAreas = Array.isArray(payload && payload.stagingAreas) ? payload.stagingAreas : [];
  const areas = [];
  const areaKeys = Object.create(null);
  rawAreas.forEach((value) => {
    const name = String(value || '').trim().slice(0, 120);
    if (!name) return;
    const key = name.toLowerCase();
    if (areaKeys[key]) return;
    areaKeys[key] = true;
    areas.push(name);
  });
  if (!areas.length) throw new Error('Centang minimal satu staging.');
  const mode = String(payload && payload.mode || 'Checklist staging').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 60) || 'Checklist staging';
  const deadline = normalizeDeadline(payload && payload.deadline);
  const runnerName = normalizePersonName(payload && payload.runnerName);
  const runnerOpsId = String(payload && payload.runnerOpsId || '').trim().toUpperCase();

  const [petugas, orders, checklist] = await Promise.all([
    loadPetugas({ query }),
    loadOrders({ query }),
    loadChecklistMap({ query })
  ]);
  if (!petugas.length) throw new Error('Tab Petugas masih kosong. Tambah runner lewat menu PIC atau isi tab Petugas terlebih dahulu.');
  const person = petugas.find((p) => {
    return runnerOpsId
      ? String(p.opsId || '').trim().toUpperCase() === runnerOpsId
      : String(p.name || '').trim().toLowerCase() === runnerName.toLowerCase();
  });
  if (!person) throw new Error('Runner tidak ditemukan di tab Petugas: ' + (runnerName || runnerOpsId || '-'));

  // Pilih task terbuka per staging yang diminta, aturan sama dengan getStagingTasks (id urut, maksimum 500 per staging).
  const merged = mergeManualOrders(orders.csvOrders, orders.manualOrders);
  const openByStaging = Object.create(null);
  merged.allOrders.forEach((order) => {
    const key = String(order.staging || '').trim().toLowerCase();
    if (!key || !areaKeys[key]) return;
    if (isOrderChecked(checklist, order.id)) return;
    if (!openByStaging[key]) openByStaging[key] = [];
    openByStaging[key].push(order.id);
  });

  const now = formatNowWib(new Date());
  const assignmentRows = [];
  const historyGroups = [];
  const skipped = [];
  areas.forEach((area) => {
    const key = area.toLowerCase();
    const ids = (openByStaging[key] || []).slice().sort((a, b) => a.localeCompare(b, 'id')).slice(0, 500);
    if (!ids.length) { skipped.push(area); return; }
    historyGroups.push({ area, ids });
    ids.forEach((id) => assignmentRows.push([id, person.opsId, person.name, deadline, session.name, now]));
  });

  if (assignmentRows.length) {
    await withTransaction(async (client) => {
      const chunkSize = 500;
      for (let offset = 0; offset < assignmentRows.length; offset += chunkSize) {
        const chunk = assignmentRows.slice(offset, offset + chunkSize);
        const values = [];
        const placeholders = [];
        chunk.forEach((row, index) => {
          const base = index * 6;
          placeholders.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`);
          values.push(row[0], row[1], row[2], row[3], row[4], row[5]);
        });
        await client.query(
          `insert into assignments (task_id, ops_id, runner_name, deadline, assigned_by, assigned_at)
           values ${placeholders.join(', ')}
           on conflict (task_id) do update
           set ops_id = excluded.ops_id, runner_name = excluded.runner_name, deadline = excluded.deadline,
               assigned_by = excluded.assigned_by, assigned_at = excluded.assigned_at`,
          values
        );
      }

      // Satu baris history per staging, sama seperti assignTasks per staging.
      for (let offset = 0; offset < historyGroups.length; offset += chunkSize) {
        const chunk = historyGroups.slice(offset, offset + chunkSize);
        const historyValues = [];
        const historyPlaceholders = chunk.map((group, index) => {
          const base = index * 9;
          historyValues.push(now, session.name, group.area, person.name, group.ids.length, mode, deadline, group.ids.join(', '), person.opsId);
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
