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
  assigned_by text not null default '',
  assigned_at text not null default ''
);

create index if not exists assignments_ops_id_upper_idx on assignments (upper(ops_id));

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

create table if not exists sessions (
  token text primary key,
  user_data jsonb not null,
  expires_at timestamptz not null
);

create index if not exists sessions_expires_at_idx on sessions (expires_at);
