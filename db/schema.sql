-- Runner Checklist — skema PostgreSQL (Neon)
-- Waktu disimpan sebagai teks "yyyy-MM-dd HH:mm:ss" WIB, sama seperti backend GAS.
-- Aman dijalankan ulang (idempotent).

-- Data task: CSV (source='csv') dan manual (source='manual').
-- ManualOrders boleh berisi ID yang sama dengan CSV; saat dibaca, baris manual menimpa baris CSV.
create table if not exists orders (
  source text not null check (source in ('csv', 'manual')),
  id text not null,
  total integer not null default 0,
  binded integer not null default 0,
  rts integer not null default 0,
  staging_area text not null default '',
  operator text not null default '',
  create_time text not null default '',
  complete_time text not null default '',
  status text not null default '',
  task_remark text not null default '',
  source_index integer not null default 0,
  imported_at text not null default '',
  primary key (source, id)
);

create index if not exists orders_staging_lower_idx on orders (lower(staging_area));
create index if not exists orders_id_lower_idx on orders (lower(id));

create table if not exists checklist (
  task_id text primary key,
  checked boolean not null default false,
  updated_at text not null default '',
  checked_by text not null default ''
);

create table if not exists import_log (
  id bigserial primary key,
  imported_at text not null,
  filename text not null default '',
  rows_imported integer not null default 0,
  h1_applied boolean not null default false,
  h1_date text not null default ''
);

create table if not exists petugas (
  ops_id text primary key,
  name text not null,
  area text not null default '',
  operators text[] not null default '{}',
  created_at text not null default '',
  updated_at text not null default ''
);

create unique index if not exists petugas_ops_id_upper_idx on petugas (upper(ops_id));

create table if not exists assignments (
  task_id text primary key,
  ops_id text not null default '',
  runner_name text not null default '',
  deadline text not null default '',
  priority text not null default 'Normal',
  assigned_by text not null default '',
  assigned_at text not null default ''
);

alter table assignments add column if not exists priority text not null default 'Normal';

create index if not exists assignments_ops_id_upper_idx on assignments (upper(ops_id));

-- Arah 1: task sebagai pekerjaan (status, prioritas, bukti, riwayat).
create table if not exists work_items (
  task_id text primary key,
  status text not null default 'terbuka',
  priority text not null default 'Normal',
  pause_reason text not null default '',
  fail_reason text not null default '',
  evidence_note text not null default '',
  evidence_photo text not null default '',
  started_at text not null default '',
  completed_at text not null default '',
  updated_at text not null default '',
  updated_by text not null default ''
);

create table if not exists work_history (
  id bigserial primary key,
  task_id text not null,
  at text not null default '',
  who text not null default '',
  role text not null default '',
  action text not null default '',
  text text not null default ''
);

create index if not exists work_history_task_idx on work_history (task_id, id desc);

create table if not exists history (
  id bigserial primary key,
  time text not null default '',
  by_name text not null default '',
  staging_area text not null default '',
  runner_name text not null default '',
  task_count integer not null default 0,
  mode text not null default '',
  deadline text not null default '',
  task_ids text not null default '',
  ops_id text not null default ''
);

-- Log pembersihan data oleh PIC (hapus checklist Done / riwayat tugas).
create table if not exists cleanup_log (
  id bigserial primary key,
  at text not null default '',
  by_name text not null default '',
  kind text not null default '',
  rows_removed integer not null default 0,
  detail text not null default ''
);

create table if not exists sessions (
  token text primary key,
  user_data jsonb not null,
  expires_at timestamptz not null
);

create index if not exists sessions_expires_at_idx on sessions (expires_at);

-- ---------------------------------------------------------------------------
-- Monitoring mandiri (tab monitoring COT 1 / COT 2)
-- Blok 1 dikunci sekali. Blok 2 disimpan sebagai snapshot baru tiap ambil.
-- Blok 3 (kontrol) ikut snapshot yang sama.
-- ---------------------------------------------------------------------------

create table if not exists cot_cutoff (
  tab text not null,
  task_id text not null,
  total integer not null default 0,
  binded integer not null default 0,
  rts integer not null default 0,
  staging_area text not null default '',
  operator text not null default '',
  create_time text not null default '',
  complete_time text not null default '',
  status text not null default '',
  task_remark text not null default '',
  captured_at text not null default '',
  primary key (tab, task_id)
);

create table if not exists cot_snapshots (
  id bigserial primary key,
  tab text not null,
  captured_at text not null,
  block1_rows integer not null default 0,
  block2_rows integer not null default 0,
  block3_rows integer not null default 0
);

create index if not exists cot_snapshots_tab_time_idx on cot_snapshots (tab, captured_at);

create table if not exists cot_snapshot_orders (
  snapshot_id bigint not null references cot_snapshots (id) on delete cascade,
  task_id text not null,
  total integer not null default 0,
  binded integer not null default 0,
  rts integer not null default 0,
  staging_area text not null default '',
  operator text not null default '',
  create_time text not null default '',
  complete_time text not null default '',
  status text not null default '',
  task_remark text not null default '',
  source_index integer not null default 0,
  primary key (snapshot_id, task_id)
);

create table if not exists cot_snapshot_control (
  snapshot_id bigint not null references cot_snapshots (id) on delete cascade,
  task_id text not null,
  total integer not null default 0,
  binded_locked integer not null default 0,
  binded_latest integer not null default 0,
  binded_lowest integer not null default 0,
  staging_locked text not null default '',
  staging_latest text not null default '',
  indicator text not null default '',
  source_index integer not null default 0,
  primary key (snapshot_id, task_id)
);

alter table cot_snapshot_control add column if not exists indicator text not null default '';

