import { CONFIG, CATEGORY_NAMES } from './config.js';
import { loadBaseData, NO_STAGING, normalizeStagingKey, stagingDisplayName } from './store.js';
import { numberValue, wibHhmm } from './time.js';
import { buildReport } from './insights.js';

function isOrderChecked(checklistMap, orderId) {
  const entry = checklistMap && checklistMap[orderId];
  return Boolean(entry && entry.checked);
}

const WORK_STATUSES = ['terbuka', 'dikerjakan', 'tertunda', 'selesai', 'gagal'];
const WORK_ACTIVE = ['terbuka', 'dikerjakan', 'tertunda'];

function addMinutesHhmm(hhmm, minutes) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!match) return '';
  const total = (Number(match[1]) * 60 + Number(match[2]) + minutes + 1440) % 1440;
  return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
}

function effectiveWorkStatus(work, checked) {
  if (work && WORK_STATUSES.indexOf(work.status) >= 0) {
    if (checked && work.status === 'terbuka') return 'selesai';
    return work.status;
  }
  return checked ? 'selesai' : 'terbuka';
}

function countChecklistStatuses(orders, checklistMap) {
  const counts = { open: 0, done: 0, all: 0 };
  (orders || []).forEach((order) => {
    counts.all++;
    if (isOrderChecked(checklistMap, order.id)) counts.done++;
    else counts.open++;
  });
  return counts;
}

function parseBindedFilter(value) {
  const token = String(value || 'all').trim();
  if (!token || token === 'all') return { type: 'all', token: 'all' };

  let match = token.match(/^range:(\d{1,15}):(\d{1,15})$/);
  if (match) {
    const min = Number(match[1]);
    const max = Number(match[2]);
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 0 || max < min) {
      throw new Error('Rentang Binded Qty tidak valid. Batas harus bilangan bulat nonnegatif dan nilai awal tidak boleh melebihi nilai akhir.');
    }
    return { type: 'range', min, max, token: `range:${min}:${max}` };
  }

  match = token.match(/^bucket:(10|100):(\d{1,15})$/);
  if (match) {
    const size = Number(match[1]);
    const start = Number(match[2]);
    if (!Number.isSafeInteger(start) || start < 0 || start % size !== 0 || !Number.isSafeInteger(start + size)) {
      throw new Error('Kelompok Binded Qty tidak valid. Awal kelompok harus bilangan bulat nonnegatif dan kelipatan 10 atau 100.');
    }
    return { type: 'bucket', size, min: start, maxExclusive: start + size, token: `bucket:${size}:${start}` };
  }

  throw new Error('Filter Binded Qty tidak valid. Pilih ulang rentang atau kelompok.');
}

function bindedFilterMatches(filter, bindedValue) {
  if (!filter || filter.type === 'all') return true;
  const binded = numberValue(bindedValue);
  if (filter.type === 'range') return binded >= filter.min && binded <= filter.max;
  if (filter.type === 'bucket') return binded >= filter.min && binded < filter.maxExclusive;
  return true;
}

function checklistFilterMatches(filter, isChecked) {
  if (filter === 'all') return true;
  if (filter === 'done') return Boolean(isChecked);
  return !isChecked;
}

const ORDER_SORT_KEYS = Object.freeze([
  'id', 'checklist', 'total', 'binded', 'rts', 'staging', 'operator',
  'createTime', 'completeTime', 'status', 'remark', 'assignedTo', 'deadline', 'workStatus'
]);
const ORDER_SORT_NUMERIC = Object.freeze(['checklist', 'total', 'binded', 'rts']);

function parseSortRequest(opts) {
  const sortBy = String(opts && opts.sortBy || '').trim();
  const key = ORDER_SORT_KEYS.indexOf(sortBy) >= 0 ? sortBy : '';
  const requestedDir = String(opts && opts.sortDir || '').trim().toLowerCase();
  const sortDir = key ? (requestedDir === 'desc' ? 'desc' : 'asc') : '';
  return { sortBy: key, sortDir };
}

function orderSortValue(order, key, ctx) {
  switch (key) {
    case 'id': return order.id;
    case 'checklist': return isOrderChecked(ctx.checklistMap, order.id) ? 1 : 0;
    case 'total': return numberValue(order.total);
    case 'binded': return numberValue(order.binded);
    case 'rts': return numberValue(order.rts);
    case 'staging': return order.staging || '';
    case 'operator': return order.operator || '';
    case 'createTime': return order.createTime || '';
    case 'completeTime': return order.completeTime || '';
    case 'status': return order.status || '';
    case 'remark': return order.remark || '';
    case 'assignedTo': {
      const assignment = ctx.assignments[order.id];
      return assignment ? (assignment.name || '') : '';
    }
    case 'deadline': {
      const assignment = ctx.assignments[order.id];
      return assignment ? (assignment.deadline || '') : '';
    }
    case 'workStatus': return effectiveWorkStatus(ctx.workMap[order.id], isOrderChecked(ctx.checklistMap, order.id));
    default: return null;
  }
}

function cleanText(value, maxLength) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

/**
 * getDashboard — port getDashboardData_ dari Code.gs.
 * Bentuk data respons dipertahankan sama agar render frontend tidak berubah.
 */
export async function getDashboard(db, request, session) {
  const optsRaw = request && typeof request === 'object' ? request : {};
  // Sumber utama: snapshot COT tab terpilih. CSV/manual sudah digabung sebagai pelengkap di loadBaseData.
  const baseData = await loadBaseData(db, { tab: optsRaw.tab });
  const allOrders = baseData.allOrders;
  const lastImport = baseData.lastImport;
  const h1Applied = Boolean(lastImport && lastImport.h1Applied && lastImport.h1Date);
  const cotSnapshot = baseData.cotSnapshot;
  const allOrdersInScope = allOrders;
  const checklistMap = baseData.checklistMap;
  const assignments = baseData.assignments || Object.create(null);
  const workMap = baseData.workMap || Object.create(null);
  // Batas waktu disimpan sebagai "HH:MM". Samakan format jam sekarang agar perbandingan teks benar.
  const clock = wibHhmm(new Date());
  const nowHhmm = clock.slice(0, 2) + ':' + clock.slice(2);
  const opts = request && typeof request === 'object' ? request : {};
  const isRunner = Boolean(session && session.role === 'runner');
  const runnerArea = isRunner ? String(session.area || '').trim().toUpperCase() : '';
  const runnerOpsId = isRunner ? String(session.opsId || '').trim().toUpperCase() : '';
  const isAssignedToRunner = (order) => {
    if (!runnerOpsId) return false;
    const assigned = assignments[order.id];
    return Boolean(assigned && String(assigned.opsId || '').trim().toUpperCase() === runnerOpsId);
  };
  const isInRunnerArea = (order) => {
    const staging = String(order.staging || '').trim().toUpperCase();
    return Boolean(runnerArea && staging && (staging === runnerArea || staging.indexOf(runnerArea) === 0));
  };
  const mineOnly = isRunner && Boolean(opts.assignedToMe);
  const baseOrders = isRunner
    ? allOrdersInScope.filter((order) => (mineOnly ? isAssignedToRunner(order) : (isInRunnerArea(order) || isAssignedToRunner(order))))
    : allOrdersInScope;
  const checklistCounts = countChecklistStatuses(baseOrders, checklistMap);

  const categoryCounts = { 'Reguler': 0, 'Paket Tipis': 0, 'Bulky': 0, 'Liquid': 0, 'MESIN': 0, 'KACA': 0, "AL QUR'AN": 0 };
  const statusSet = Object.create(null);
  const stagingByKey = Object.create(null);
  const runnerLoad = Object.create(null);
  const runnerOpenCount = Object.create(null);
  let completeTimeRows = 0;

  baseOrders.forEach((order) => {
    if (order.completeDate) completeTimeRows++;
    order.categories.forEach((category) => {
      if (categoryCounts[category] !== undefined) categoryCounts[category]++;
    });
    if (order.status) statusSet[order.status] = true;
    const stagingName = stagingDisplayName(order.staging);
    const stagingKey = normalizeStagingKey(stagingName);
    if (!stagingByKey[stagingKey]) {
      stagingByKey[stagingKey] = {
        name: stagingName, count: 0, done: 0, open: 0, openBinded: 0,
        unassigned: 0, unassignedBinded: 0,
        checkers: Object.create(null), assigned: Object.create(null)
      };
    }
    const bucket = stagingByKey[stagingKey];
    bucket.count++;
    const checklistEntry = checklistMap[order.id];
    if (checklistEntry && checklistEntry.checked) {
      bucket.done++;
      const by = String(checklistEntry.checkedBy || '').trim() || 'Tidak diketahui';
      bucket.checkers[by] = (bucket.checkers[by] || 0) + 1;
    } else {
      bucket.open++;
      bucket.openBinded += numberValue(order.binded);
      const assigned = assignments[order.id];
      if (assigned && assigned.name) {
        bucket.assigned[assigned.name] = true;
        const loadKey = String(assigned.opsId || '').trim().toUpperCase();
        if (loadKey) {
          runnerLoad[loadKey] = (runnerLoad[loadKey] || 0) + numberValue(order.binded);
          runnerOpenCount[loadKey] = (runnerOpenCount[loadKey] || 0) + 1;
        }
      } else {
        bucket.unassigned++;
        bucket.unassignedBinded += numberValue(order.binded);
      }
    }
  });

  const stagingOptions = Object.keys(stagingByKey)
    .map((key) => {
      const bucket = stagingByKey[key];
      return {
        name: bucket.name,
        count: bucket.count,
        done: bucket.done,
        open: bucket.open,
        openBinded: bucket.openBinded,
        unassigned: bucket.unassigned,
        unassignedBinded: bucket.unassignedBinded,
        checkers: Object.keys(bucket.checkers)
          .map((name) => ({ name, count: bucket.checkers[name] }))
          .sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'id')),
        assignedTo: Object.keys(bucket.assigned).sort((a, b) => a.localeCompare(b, 'id'))
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'id'));

  const search = String(opts.search || '').trim().toLowerCase().slice(0, 120);
  const selectedCategory = CATEGORY_NAMES.indexOf(String(opts.category || '')) >= 0 ? String(opts.category) : 'all';
  const selectedStatus = String(opts.status || '').trim();
  const requestedChecklistFilter = String(opts.checklistFilter || 'open').trim().toLowerCase();
  const checklistFilter = ['open', 'done', 'all'].indexOf(requestedChecklistFilter) >= 0 ? requestedChecklistFilter : 'open';
  const bindedFilter = parseBindedFilter(opts.bindedFilter);
  const requestedWorkFilter = String(opts.workFilter || 'all').trim().toLowerCase();
  const workFilter = ['all', 'late'].concat(WORK_STATUSES).indexOf(requestedWorkFilter) >= 0 ? requestedWorkFilter : 'all';
  // Nama area dipakai apa adanya (hanya trim); jangan rapatkan spasi agar cocok dengan stagingOptions.
  const selectedStaging = String(opts.stagingFilter || '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 120);
  const selectedStagingKey = normalizeStagingKey(selectedStaging);
  const checkedByFilter = cleanText(opts.checkedBy, 80);
  const checkedByKey = checkedByFilter.toLowerCase();
  let page = Math.max(1, parseInt(opts.page, 10) || 1);
  const pageSize = Math.min(CONFIG.pageSizeMax, Math.max(1, parseInt(opts.pageSize, 10) || CONFIG.pageSizeDefault));

  const filtered = baseOrders.filter((order) => {
    if (workFilter === 'all' && !checklistFilterMatches(checklistFilter, isOrderChecked(checklistMap, order.id))) return false;
    if (!bindedFilterMatches(bindedFilter, order.binded)) return false;
    if (selectedStaging && normalizeStagingKey(order.staging) !== selectedStagingKey) return false;
    if (checkedByKey) {
      const entry = checklistMap[order.id];
      if (!entry || !entry.checked) return false;
      if (String(entry.checkedBy || '').trim().toLowerCase() !== checkedByKey) return false;
    }
    if (selectedCategory !== 'all' && order.categories.indexOf(selectedCategory) < 0) return false;
    if (selectedStatus && order.status !== selectedStatus) return false;
    if (workFilter !== 'all') {
      const work = workMap[order.id];
      const status = effectiveWorkStatus(work, isOrderChecked(checklistMap, order.id));
      const assignment = assignments[order.id];
      if (workFilter === 'late') {
        if (WORK_ACTIVE.indexOf(status) < 0) return false;
        if (!assignment || !assignment.deadline || assignment.deadline >= nowHhmm) return false;
      } else if (status !== workFilter) return false;
    }
    if (search) {
      const stagingText = order.staging || NO_STAGING;
      const haystack = [order.id, order.operator, stagingText, order.staging ? '' : 'tanpa staging', order.status, order.remark].join(' ').toLowerCase();
      if (haystack.indexOf(search) < 0) return false;
    }
    return true;
  });

  const sortRequest = parseSortRequest(opts);
  if (sortRequest.sortBy) {
    // Urutan pilihan pengguna lewat header kolom; nilai kosong selalu di akhir.
    const numeric = ORDER_SORT_NUMERIC.indexOf(sortRequest.sortBy) >= 0;
    const ctx = { checklistMap, assignments, workMap };
    const values = new Map(filtered.map((order) => [order, orderSortValue(order, sortRequest.sortBy, ctx)]));
    const dir = sortRequest.sortDir === 'desc' ? -1 : 1;
    filtered.sort((a, b) => {
      const av = values.get(a);
      const bv = values.get(b);
      const aEmpty = av === null || av === undefined || av === '';
      const bEmpty = bv === null || bv === undefined || bv === '';
      if (aEmpty !== bEmpty) return aEmpty ? 1 : -1;
      if (!aEmpty) {
        const cmp = numeric
          ? ((Number(av) || 0) - (Number(bv) || 0))
          : String(av).localeCompare(String(bv), 'id', { numeric: true, sensitivity: 'base' });
        if (cmp !== 0) return cmp * dir;
      }
      return (a.sourceIndex - b.sourceIndex) || String(a.id).localeCompare(String(b.id), 'id');
    });
  } else if (mineOnly) {
    // Tugas Saya: batas waktu terdekat dulu (tanpa batas waktu paling akhir).
    filtered.sort((a, b) => {
      const aa = assignments[a.id] || {};
      const bb = assignments[b.id] || {};
      const da = aa.deadline || '99:99';
      const db = bb.deadline || '99:99';
      if (da !== db) return da < db ? -1 : 1;
      const ta = Date.parse(aa.at || '') || 0;
      const tb = Date.parse(bb.at || '') || 0;
      return (ta - tb) || (a.sourceIndex - b.sourceIndex);
    });
  } else {
    filtered.sort((a, b) => (b.binded - a.binded) || (a.sourceIndex - b.sourceIndex));
  }

  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  page = Math.min(page, pageCount);
  const start = (page - 1) * pageSize;
  const items = filtered.slice(start, start + pageSize).map((order) => {
    const checklist = checklistMap[order.id];
    const assignment = assignments[order.id];
    const work = workMap[order.id];
    const workStatus = effectiveWorkStatus(work, isOrderChecked(checklistMap, order.id));
    return {
      id: order.id,
      total: order.total,
      binded: order.binded,
      rts: order.rts,
      staging: order.staging,
      operator: order.operator,
      createTime: order.createTime,
      completeTime: order.completeTime,
      status: order.status,
      remark: order.remark,
      categories: order.categories,
      checklistChecked: Boolean(checklist && checklist.checked),
      checklistBy: checklist ? checklist.checkedBy : '',
      checklistAt: checklist ? checklist.updatedAt : '',
      assignedTo: assignment ? assignment.name : '',
      assignedOpsId: assignment ? assignment.opsId : '',
      deadline: assignment ? assignment.deadline : '',
      priority: (assignment && assignment.priority) || (work && work.priority) || 'Normal',
      workStatus,
      workPauseReason: work ? work.pauseReason : '',
      workFailReason: work ? work.failReason : '',
      workEvidenceNote: work ? work.evidenceNote : '',
      workHasPhoto: Boolean(work && work.hasPhoto),
      workUpdatedAt: work ? work.updatedAt : '',
      workUpdatedBy: work ? work.updatedBy : '',
      sourceIndex: order.sourceIndex
    };
  });

  const runnerAssignedOpen = isRunner
    ? allOrdersInScope.filter((order) => isAssignedToRunner(order) && !isOrderChecked(checklistMap, order.id)).length
    : 0;

  const workCounts = { terbuka: 0, dikerjakan: 0, tertunda: 0, selesai: 0, gagal: 0, late: 0 };
  const escalation = [];
  const isPic = Boolean(session && session.role === 'pic');
  const soonHhmm = addMinutesHhmm(nowHhmm, 60);
  baseOrders.forEach((order) => {
    const work = workMap[order.id];
    const status = effectiveWorkStatus(work, isOrderChecked(checklistMap, order.id));
    if (workCounts[status] !== undefined) workCounts[status]++;
    const assignment = assignments[order.id];
    if (WORK_ACTIVE.indexOf(status) >= 0 && assignment && assignment.deadline && assignment.deadline < nowHhmm) workCounts.late++;
    if (isPic && assignment && assignment.deadline && WORK_ACTIVE.indexOf(status) >= 0) {
      const late = assignment.deadline < nowHhmm;
      const notStarted = !late && status === 'terbuka' && assignment.deadline <= soonHhmm;
      if (late || notStarted) {
        escalation.push({
          id: order.id,
          staging: order.staging,
          operator: order.operator,
          binded: numberValue(order.binded),
          deadline: assignment.deadline,
          priority: assignment.priority || (work && work.priority) || 'Normal',
          workStatus: status,
          assignedTo: assignment.name || '',
          assignedOpsId: assignment.opsId || '',
          kind: late ? 'late' : 'belum_mulai',
          late
        });
      }
    }
  });
  escalation.sort((a, b) => {
    if (a.late !== b.late) return a.late ? -1 : 1;
    if (a.deadline !== b.deadline) return a.deadline < b.deadline ? -1 : 1;
    return (b.binded - a.binded) || String(a.id).localeCompare(String(b.id), 'id');
  });

  // Arah 4: angka keputusan, progres area, tren 7 hari, dan hal yang perlu perhatian.
  const report = buildReport({
    orders: baseOrders,
    checklistMap,
    assignments,
    workMap,
    petugas: baseData.petugas || [],
    session,
    now: new Date(),
    nowHhmm,
    statusOf: (order) => effectiveWorkStatus(workMap[order.id], isOrderChecked(checklistMap, order.id))
  });

  const response = {
    report,
    items,
    session: session ? { role: session.role, opsId: session.opsId || '', name: session.name || '', area: session.area || '' } : null,
    selectedTab: baseData.selectedTab,
    cotTabs: baseData.cotTabs,
    cotSnapshot,
    stats: {
      cotRows: baseData.cotRows,
      csvRows: baseData.importedOrdersCount,
      manualRows: baseData.manualOrdersCount,
      totalRows: allOrders.length,
      completeTimeRows,
      visibleRows: baseOrders.length,
      filteredRows: filtered.length,
      runnerAssignedOpen,
      categories: categoryCounts
    },
    filter: {
      h1Applied,
      h1Date: h1Applied ? lastImport.h1Date : '',
      importedAt: lastImport ? lastImport.importedAt : '',
      label: cotSnapshot
        ? 'Sumber ' + cotSnapshot.tab
        : (h1Applied ? 'H-1 aktif' : (lastImport ? 'Semua tanggal' : 'Belum ada data'))
    },
    lastImport,
    statusOptions: Object.keys(statusSet).sort(),
    checklistFilter,
    checklistCounts,
    workFilter,
    workCounts,
    bindedFilter: bindedFilter.token,
    stagingFilter: selectedStaging
      ? (stagingByKey[selectedStagingKey] ? stagingByKey[selectedStagingKey].name : stagingDisplayName(selectedStaging))
      : 'all',
    stagingOptions,
    checkedBy: checkedByFilter,
    page,
    pageSize,
    pageCount,
    sortBy: sortRequest.sortBy,
    sortDir: sortRequest.sortDir
  };

  if (session && session.role === 'pic') {
    response.petugas = (baseData.petugas || []).map((person) => {
      const key = String(person.opsId || '').trim().toUpperCase();
      return {
        opsId: person.opsId,
        name: person.name,
        area: person.area,
        operators: person.operators,
        load: runnerLoad[key] || 0,
        openCount: runnerOpenCount[key] || 0
      };
    });
    response.history = baseData.history || [];
    response.cleanupLog = baseData.cleanupLog || [];
    // Arah 3: antrean staging untuk bagi otomatis, beban runner, dan eskalasi.
    response.queue = {
      now: nowHhmm,
      areas: stagingOptions
        .filter((area) => area.unassigned > 0)
        .map((area) => ({
          name: area.name,
          unassigned: area.unassigned,
          unassignedBinded: area.unassignedBinded,
          open: area.open,
          openBinded: area.openBinded
        })),
      runners: response.petugas.map((person) => ({
        opsId: person.opsId,
        name: person.name,
        area: person.area,
        operators: person.operators,
        load: person.load,
        openCount: person.openCount
      })),
      escalation: escalation.slice(0, 100),
      escalationTotal: escalation.length
    };
  }
  return response;
}
