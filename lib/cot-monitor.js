// Data Monitoring COT untuk aplikasi (hanya baca snapshot terbaru per tab).
import { COT_TABS } from './cot.js';

const COT_MODES = Object.freeze(['all', 'active', 'binded_diff', 'staging_diff']);

function cleanText(value, maxLength) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, '\\$&');
}

async function loadSummary(db, snapshotId) {
  const { rows } = await db.query(
    `select count(*)::int as total_rows,
            count(*) filter (where binded_latest > 0)::int as active_rows,
            count(*) filter (where binded_latest <> binded_locked)::int as binded_diff_rows,
            count(*) filter (where staging_latest <> '' and staging_latest <> staging_locked)::int as staging_diff_rows,
            coalesce(sum(binded_locked), 0)::int as binded_locked_sum,
            coalesce(sum(binded_latest), 0)::int as binded_latest_sum
     from cot_snapshot_control
     where snapshot_id = $1`,
    [snapshotId]
  );
  const row = rows[0] || {};
  return {
    totalRows: Number(row.total_rows || 0),
    activeRows: Number(row.active_rows || 0),
    bindedDiffRows: Number(row.binded_diff_rows || 0),
    stagingDiffRows: Number(row.staging_diff_rows || 0),
    bindedLockedSum: Number(row.binded_locked_sum || 0),
    bindedLatestSum: Number(row.binded_latest_sum || 0)
  };
}

export async function getCotMonitoring(db, payload) {
  const requestedTab = cleanText(payload && payload.tab, 60);
  const tab = COT_TABS.indexOf(requestedTab) >= 0 ? requestedTab : COT_TABS[0];
  const requestedMode = cleanText(payload && payload.mode, 30);
  const mode = COT_MODES.indexOf(requestedMode) >= 0 ? requestedMode : 'all';
  const search = cleanText(payload && payload.search, 80);
  let page = Math.max(1, parseInt(payload && payload.page, 10) || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(payload && payload.pageSize, 10) || 50));

  const latest = await db.query(
    `select distinct on (tab) id, tab, captured_at, block1_rows, block2_rows, block3_rows
     from cot_snapshots
     where tab = any($1::text[])
     order by tab, id desc`,
    [COT_TABS]
  );
  const latestByTab = new Map();
  for (const row of latest.rows) latestByTab.set(row.tab, row);
  const tabs = COT_TABS.filter((name) => latestByTab.has(name)).map((name) => ({ tab: name }));
  const selectedTab = tabs.some((item) => item.tab === tab) ? tab : (tabs[0] ? tabs[0].tab : tab);
  const snapshot = latestByTab.get(selectedTab) || null;

  if (!snapshot) {
    return {
      tabs: [],
      selectedTab,
      snapshot: null,
      mode,
      search,
      page: 1,
      pageSize,
      pageCount: 1,
      filteredRows: 0,
      items: []
    };
  }

  const snapshotId = Number(snapshot.id);
  const where = ['c.snapshot_id = $1'];
  const params = [snapshotId, selectedTab];
  if (mode === 'active') where.push('c.binded_latest > 0');
  else if (mode === 'binded_diff') where.push('c.binded_latest <> c.binded_locked');
  else if (mode === 'staging_diff') where.push("c.staging_latest <> '' and c.staging_latest <> c.staging_locked");
  if (search) {
    params.push('%' + escapeLike(search) + '%');
    const p = '$' + params.length;
    where.push(
      `(c.task_id ilike ${p} escape '\\' or c.staging_latest ilike ${p} escape '\\'` +
      ` or c.staging_locked ilike ${p} escape '\\' or coalesce(cc.operator, '') ilike ${p} escape '\\'` +
      ` or coalesce(cc.status, '') ilike ${p} escape '\\')`
    );
  }
  const join = 'from cot_snapshot_control c left join cot_cutoff cc on cc.tab = $2 and cc.task_id = c.task_id';
  const whereSql = where.join(' and ');

  const [summary, countResult] = await Promise.all([
    loadSummary(db, snapshotId),
    db.query(`select count(*)::int as n ${join} where ${whereSql}`, params)
  ]);
  const filteredRows = Number((countResult.rows[0] || {}).n || 0);
  const pageCount = Math.max(1, Math.ceil(filteredRows / pageSize));
  page = Math.min(page, pageCount);

  const rowsResult = await db.query(
    `select c.task_id, c.total, c.binded_locked, c.binded_latest, c.binded_lowest,
            c.staging_locked, c.staging_latest,
            coalesce(cc.operator, '') as operator, coalesce(cc.status, '') as status
     ${join}
     where ${whereSql}
     order by c.binded_latest desc, c.source_index asc, c.task_id asc
     limit $${params.length + 1} offset $${params.length + 2}`,
    params.concat([pageSize, (page - 1) * pageSize])
  );

  return {
    tabs,
    selectedTab,
    snapshot: {
      id: snapshotId,
      tab: selectedTab,
      capturedAt: snapshot.captured_at,
      block1Rows: Number(snapshot.block1_rows || 0),
      block2Rows: Number(snapshot.block2_rows || 0),
      block3Rows: Number(snapshot.block3_rows || 0),
      summary
    },
    mode,
    search,
    page,
    pageSize,
    pageCount,
    filteredRows,
    items: rowsResult.rows.map((row) => ({
      taskId: String(row.task_id || ''),
      total: Number(row.total || 0),
      bindedLocked: Number(row.binded_locked || 0),
      bindedLatest: Number(row.binded_latest || 0),
      bindedLowest: Number(row.binded_lowest || 0),
      stagingLocked: String(row.staging_locked || ''),
      stagingLatest: String(row.staging_latest || ''),
      operator: String(row.operator || ''),
      status: String(row.status || '')
    }))
  };
}
