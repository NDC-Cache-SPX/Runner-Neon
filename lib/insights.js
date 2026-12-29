import { datePart } from './time.js';

// Arah 4: dashboard sebagai alat keputusan.
// Semua angka dihitung dari data yang sudah dimuat getDashboard (task aktif, checklist, penugasan, pekerjaan).
// PIC: semua task dalam cakupan. Runner: hanya task yang ditugaskan ke dirinya sendiri.

const ACTIVE_STATUSES = ['terbuka', 'dikerjakan', 'tertunda'];
const AGING_MINUTES = 120;
const MAX_DURATION_MINUTES = 24 * 60;

function wibEpoch(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(text || '').trim());
  if (!match) return 0;
  return Date.UTC(
    Number(match[1]), Number(match[2]) - 1, Number(match[3]),
    Number(match[4]) - 7, Number(match[5]), Number(match[6] || 0)
  );
}

function durationMinutes(startText, endText) {
  const start = wibEpoch(startText);
  const end = wibEpoch(endText);
  if (!start || !end || end <= start) return 0;
  const minutes = (end - start) / 60000;
  return minutes > MAX_DURATION_MINUTES ? 0 : minutes;
}

function roundMinutes(sum, count) {
  return count > 0 ? Math.round(sum / count) : 0;
}

export function formatDuration(minutes) {
  const value = Math.max(0, Math.round(Number(minutes) || 0));
  if (value < 60) return value + ' mnt';
  const hours = Math.floor(value / 60);
  const rest = value % 60;
  return rest ? hours + ' j ' + rest + ' mnt' : hours + ' j';
}

function lastSevenDays(today) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(today || ''));
  if (!match) return [];
  const base = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const date = new Date(base - i * 86400000).toISOString().slice(0, 10);
    days.push({ date, label: date.slice(8, 10) + '/' + date.slice(5, 7), done: 0 });
  }
  return days;
}

function emptyBucket(extra) {
  return Object.assign({
    total: 0, done: 0, failed: 0, late: 0, active: 0, unassigned: 0,
    minutesSum: 0, minutesCount: 0
  }, extra || {});
}

function addDuration(bucket, minutes) {
  if (minutes > 0) {
    bucket.minutesSum += minutes;
    bucket.minutesCount += 1;
  }
}

/**
 * Hitung ringkasan keputusan, progres per area, tren 7 hari, beban runner, dan hal yang perlu perhatian.
 * Untuk runner hanya tugas yang ditugaskan ke dirinya sendiri; areas kosong dan runners kosong.
 */
export function buildReport(options) {
  const opts = options || {};
  const orders = Array.isArray(opts.orders) ? opts.orders : [];
  const checklistMap = opts.checklistMap || Object.create(null);
  const assignments = opts.assignments || Object.create(null);
  const workMap = opts.workMap || Object.create(null);
  const petugas = Array.isArray(opts.petugas) ? opts.petugas : [];
  const session = opts.session || {};
  const now = opts.now instanceof Date ? opts.now : new Date();
  const nowMs = now.getTime();
  const today = datePart(now);
  const statusOf = typeof opts.statusOf === 'function'
    ? opts.statusOf
    : (order) => (checklistMap[order.id] && checklistMap[order.id].checked ? 'selesai' : 'terbuka');
  const isPic = session.role === 'pic';
  const runnerOpsId = !isPic ? String(session.opsId || '').trim().toUpperCase() : '';

  const summary = {
    total: 0, active: 0, terbuka: 0, dikerjakan: 0, tertunda: 0,
    done: 0, failed: 0, late: 0, unassigned: 0, doneToday: 0,
    minutesSum: 0, minutesCount: 0, agingCount: 0
  };
  const areaMap = new Map();
  const runnerMap = new Map();
  const daily = lastSevenDays(today);
  const dailyByDate = new Map(daily.map((day) => [day.date, day]));
  const aging = [];

  petugas.forEach((person) => {
    const key = String(person.opsId || '').trim().toUpperCase();
    if (!key) return;
    runnerMap.set(key, emptyBucket({
      opsId: person.opsId, name: person.name, area: person.area || '',
      operators: person.operators || [], load: 0, openCount: 0
    }));
  });

  orders.forEach((order) => {
    const work = workMap[order.id];
    const assignment = assignments[order.id];
    const checklist = checklistMap[order.id];
    const status = statusOf(order);
    const binded = Number(order.binded || 0);
    const active = ACTIVE_STATUSES.indexOf(status) >= 0;
    const assignedOpsId = String(assignment && assignment.opsId || '').trim().toUpperCase();
    const isMine = Boolean(runnerOpsId && assignedOpsId === runnerOpsId);
    if (!isPic && !isMine) return;

    const assignedAt = assignment && assignment.at ? assignment.at : '';
    const completedAt = (work && work.completedAt) || (checklist && checklist.checked ? checklist.updatedAt : '');
    const startedAt = (work && work.startedAt) || assignedAt;
    const minutes = status === 'selesai' ? durationMinutes(startedAt, completedAt) : 0;
    const completedDate = completedAt ? String(completedAt).slice(0, 10) : '';
    const late = active && Boolean(assignment && assignment.deadline) && String(assignment.deadline) < opts.nowHhmm;
    const ageMinutes = active && assignedAt && wibEpoch(assignedAt) > 0 ? Math.floor((nowMs - wibEpoch(assignedAt)) / 60000) : 0;
    const areaName = String(order.staging || '').trim() || '—';

    // Ringkasan: semua task untuk PIC, tugas sendiri untuk runner.
    summary.total++;
    if (active) summary.active++;
    if (status === 'selesai') summary.done++;
    else if (status === 'gagal') summary.failed++;
    else if (ACTIVE_STATUSES.indexOf(status) >= 0) summary[status]++;
    if (active && !assignment) summary.unassigned++;
    if (late) summary.late++;
    if (status === 'selesai') {
      addDuration(summary, minutes);
      if (completedDate && completedDate === today) summary.doneToday++;
      if (dailyByDate.has(completedDate)) dailyByDate.get(completedDate).done++;
    }
    if (active && ageMinutes >= AGING_MINUTES) {
      summary.agingCount++;
      if (isPic) {
        aging.push({
          id: order.id, assignee: (assignment && assignment.name) || '', ageMinutes
        });
      }
    }

    if (!isPic) return;

    // Progres per area.
    if (!areaMap.has(areaName)) areaMap.set(areaName, emptyBucket({ name: areaName }));
    const area = areaMap.get(areaName);
    area.total++;
    if (active) area.active++;
    if (active && !assignment) area.unassigned++;
    if (status === 'selesai') area.done++;
    else if (status === 'gagal') area.failed++;
    if (status === 'selesai') addDuration(area, minutes);
    if (late) area.late++;

    // Beban dan hasil per runner.
    if (assignment) {
      const runner = runnerMap.get(assignedOpsId);
      if (runner) {
        if (active) {
          runner.load += binded;
          runner.openCount += 1;
        }
        if (status === 'selesai') runner.done++;
        else if (status === 'gagal') runner.failed++;
        if (status === 'selesai') addDuration(runner, minutes);
        if (late) runner.late++;
      }
    }
  });

  const areas = [...areaMap.values()].map((area) => ({
    name: area.name,
    total: area.total,
    done: area.done,
    active: area.active,
    failed: area.failed,
    late: area.late,
    unassigned: area.unassigned,
    progressPct: area.total ? Math.round((area.done / area.total) * 100) : 0,
    avgMinutes: roundMinutes(area.minutesSum, area.minutesCount),
    avgSample: area.minutesCount
  })).sort((a, b) => (b.active - a.active) || (b.total - a.total) || a.name.localeCompare(b.name, 'id'));

  const runners = [...runnerMap.values()].map((runner) => ({
    opsId: runner.opsId,
    name: runner.name,
    area: runner.area,
    operators: runner.operators,
    load: runner.load,
    openCount: runner.openCount,
    done: runner.done,
    failed: runner.failed,
    late: runner.late,
    avgMinutes: roundMinutes(runner.minutesSum, runner.minutesCount),
    avgSample: runner.minutesCount,
    overloaded: false
  })).sort((a, b) => (b.load - a.load) || a.name.localeCompare(b.name, 'id'));

  const avgLoad = runners.length ? runners.reduce((sum, runner) => sum + runner.load, 0) / runners.length : 0;
  if (runners.length >= 2 && avgLoad > 0) {
    runners.forEach((runner) => { runner.overloaded = runner.load > avgLoad * 1.5 && runner.load > 0; });
  }

  const summaryOut = {
    total: summary.total,
    active: summary.active,
    terbuka: summary.terbuka,
    dikerjakan: summary.dikerjakan,
    tertunda: summary.tertunda,
    done: summary.done,
    failed: summary.failed,
    late: summary.late,
    unassigned: summary.unassigned,
    doneToday: summary.doneToday,
    avgMinutes: roundMinutes(summary.minutesSum, summary.minutesCount),
    avgSample: summary.minutesCount,
    agingCount: summary.agingCount,
    progressPct: summary.total ? Math.round((summary.done / summary.total) * 100) : 0
  };

  // Notifikasi proaktif.
  const insights = [];
  if (isPic) {
    if (summaryOut.late > 0) {
      insights.push({ level: 'danger', kind: 'late', text: summaryOut.late + ' task lewat batas waktu. Buka tab Antrean staging untuk melihat eskalasi.' });
    }
    if (summaryOut.agingCount > 0) {
      aging.sort((a, b) => b.ageMinutes - a.ageMinutes);
      const sample = aging.slice(0, 3).map((item) => item.id + ' (' + (item.assignee || '—') + ', ' + formatDuration(item.ageMinutes) + ')').join('; ');
      insights.push({ level: 'warn', kind: 'aging', text: summaryOut.agingCount + ' task menginap lebih dari 2 jam sejak ditugaskan dan belum selesai. Contoh: ' + sample + '.' });
    }
    const unassignedAreas = areas.filter((area) => area.unassigned > 0).length;
    if (summaryOut.unassigned > 0) {
      insights.push({ level: 'warn', kind: 'unassigned', text: summaryOut.unassigned + ' task terbuka belum ditugaskan di ' + unassignedAreas + ' staging. Buka tab Antrean staging untuk membagikannya.' });
    }
    if (summaryOut.failed > 0) {
      insights.push({ level: 'warn', kind: 'failed', text: summaryOut.failed + ' task berstatus Gagal. Buka daftar task dengan filter Gagal untuk memeriksa dan membuka ulang bila perlu.' });
    }
    if (summaryOut.avgSample > 0) {
      const slowAreas = areas
        .filter((area) => area.avgSample >= 3 && area.avgMinutes > summaryOut.avgMinutes * 1.5 && area.avgMinutes > 30)
        .sort((a, b) => b.avgMinutes - a.avgMinutes)
        .slice(0, 3);
      slowAreas.forEach((area) => {
        insights.push({ level: 'warn', kind: 'slow_area', text: 'Area ' + area.name + ' lambat: rata-rata ' + formatDuration(area.avgMinutes) + ' (rata-rata semua ' + formatDuration(summaryOut.avgMinutes) + ').' });
      });
    }
    if (avgLoad > 0) {
      runners.filter((runner) => runner.overloaded).slice(0, 3).forEach((runner) => {
        insights.push({ level: 'warn', kind: 'overload', text: 'Runner ' + runner.name + ' kelebihan beban: ' + runner.load + ' binded (rata-rata ' + Math.round(avgLoad) + ' binded).' });
      });
    }
    if (!insights.length) {
      insights.push({ level: 'info', kind: 'ok', text: 'Tidak ada yang mendesak. Semua task aktif masih dalam batas.' });
    }
  } else {
    if (summaryOut.late > 0) insights.push({ level: 'danger', kind: 'late', text: summaryOut.late + ' tugas Anda lewat batas waktu. Segera selesaikan atau kabari PIC.' });
    if (summaryOut.agingCount > 0) insights.push({ level: 'warn', kind: 'aging', text: summaryOut.agingCount + ' tugas Anda belum selesai lebih dari 2 jam sejak ditugaskan.' });
    if (!insights.length) insights.push({ level: 'info', kind: 'ok', text: summaryOut.active > 0 ? 'Tugas Anda masih dalam batas waktu.' : 'Tidak ada tugas aktif.' });
  }

  return {
    scope: isPic ? 'pic' : 'runner',
    summary: summaryOut,
    daily,
    areas,
    runners: isPic ? runners : [],
    insights
  };
}
