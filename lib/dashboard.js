import { CONFIG, CATEGORY_NAMES } from './config.js';
import { loadBaseData } from './store.js';
import { numberValue } from './time.js';

function isOrderChecked(checklistMap, orderId) {
  const entry = checklistMap && checklistMap[orderId];
  return Boolean(entry && entry.checked);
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
  const baseData = await loadBaseData(db);
  const allOrders = baseData.allOrders;
  const lastImport = baseData.lastImport;
  const h1Applied = Boolean(lastImport && lastImport.h1Applied && lastImport.h1Date);

  // Aturan H-1 hanya untuk CSV terbaru. ManualOrders selalu ikut dan menimpa CSV dengan ID sama.
  const visibleCsvOrders = h1Applied
    ? baseData.csvOrders.filter((order) => order.completeDate === lastImport.h1Date)
    : baseData.csvOrders.slice();
  const allOrdersInScope = visibleCsvOrders.concat(baseData.manualOrders);
  const checklistMap = baseData.checklistMap;
  const assignments = baseData.assignments || Object.create(null);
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
  let completeTimeRows = 0;

  baseOrders.forEach((order) => {
    if (order.completeDate) completeTimeRows++;
    order.categories.forEach((category) => {
      if (categoryCounts[category] !== undefined) categoryCounts[category]++;
    });
    if (order.status) statusSet[order.status] = true;
    const stagingName = String(order.staging || '').trim();
    if (stagingName) {
      const stagingKey = stagingName.toLowerCase();
      if (!stagingByKey[stagingKey]) {
        stagingByKey[stagingKey] = {
          name: stagingName, count: 0, done: 0, open: 0, openBinded: 0,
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
          if (loadKey) runnerLoad[loadKey] = (runnerLoad[loadKey] || 0) + numberValue(order.binded);
        }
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
  const selectedStaging = cleanText(opts.stagingFilter, 120);
  const selectedStagingKey = selectedStaging.toLowerCase();
  const checkedByFilter = cleanText(opts.checkedBy, 80);
  const checkedByKey = checkedByFilter.toLowerCase();
  let page = Math.max(1, parseInt(opts.page, 10) || 1);
  const pageSize = Math.min(CONFIG.pageSizeMax, Math.max(1, parseInt(opts.pageSize, 10) || CONFIG.pageSizeDefault));

  const filtered = baseOrders.filter((order) => {
    if (!checklistFilterMatches(checklistFilter, isOrderChecked(checklistMap, order.id))) return false;
    if (!bindedFilterMatches(bindedFilter, order.binded)) return false;
    if (selectedStagingKey && String(order.staging || '').trim().toLowerCase() !== selectedStagingKey) return false;
    if (checkedByKey) {
      const entry = checklistMap[order.id];
      if (!entry || !entry.checked) return false;
      if (String(entry.checkedBy || '').trim().toLowerCase() !== checkedByKey) return false;
    }
    if (selectedCategory !== 'all' && order.categories.indexOf(selectedCategory) < 0) return false;
    if (selectedStatus && order.status !== selectedStatus) return false;
    if (search) {
      const haystack = [order.id, order.operator, order.staging, order.status, order.remark].join(' ').toLowerCase();
      if (haystack.indexOf(search) < 0) return false;
    }
    return true;
  });

  if (mineOnly) {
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
      sourceIndex: order.sourceIndex
    };
  });

  const runnerAssignedOpen = isRunner
    ? allOrdersInScope.filter((order) => isAssignedToRunner(order) && !isOrderChecked(checklistMap, order.id)).length
    : 0;

  const response = {
    items,
    session: session ? { role: session.role, opsId: session.opsId || '', name: session.name || '', area: session.area || '' } : null,
    stats: {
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
      label: h1Applied ? 'H-1 aktif' : (lastImport ? 'Semua tanggal' : 'Belum ada CSV')
    },
    lastImport,
    statusOptions: Object.keys(statusSet).sort(),
    checklistFilter,
    checklistCounts,
    bindedFilter: bindedFilter.token,
    stagingFilter: selectedStaging
      ? (stagingByKey[selectedStagingKey] ? stagingByKey[selectedStagingKey].name : selectedStaging)
      : 'all',
    stagingOptions,
    checkedBy: checkedByFilter,
    page,
    pageSize,
    pageCount
  };

  if (session && session.role === 'pic') {
    response.petugas = (baseData.petugas || []).map((person) => ({
      opsId: person.opsId,
      name: person.name,
      area: person.area,
      operators: person.operators,
      load: runnerLoad[String(person.opsId || '').trim().toUpperCase()] || 0
    }));
    response.history = baseData.history || [];
  }
  return response;
}
