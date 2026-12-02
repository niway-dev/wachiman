create table meta (
  key text primary key,
  value text not null
);

create table machines (
  id text primary key,
  one integer not null default 1 unique check (one = 1),
  created_at text not null,
  os text,
  arch text,
  cpu text,
  memory_gb integer
);

create table projects (
  id text primary key,
  repo_key text not null,
  root text not null default '',
  group_name text,
  name text not null,
  upload_id text not null unique,
  shared_id text,
  shared_since text,
  send integer not null default 0,
  send_from text,
  created_at text not null,
  unique (repo_key, root)
);

create table runs (
  id text primary key,
  project_id text not null references projects (id),
  machine_id text not null references machines (id),
  command text not null,
  round integer,
  target_kind text not null,
  pr_number integer,
  branch text,
  base_sha text,
  head_sha text,
  commits integer,
  files_changed integer,
  lines_added integer,
  lines_removed integer,
  files_reviewed integer,
  files_skipped integer,
  wachiman_version text not null,
  provider text not null,
  provider_version text,
  model text,
  effort text,
  profile text,
  credential text not null,
  state text not null,
  pid integer,
  heartbeat_at text,
  stop text,
  risk_level text,
  findings integer,
  cost_usd real not null default 0,
  unknown_cost_calls integer not null default 0,
  started_at text not null,
  ended_at text,
  imported integer not null default 0,
  uploaded_at text
);
create index runs_project_started on runs (project_id, started_at);
create index runs_head on runs (head_sha);

create table calls (
  id text primary key,
  run_id text not null references runs (id) on delete cascade,
  seq integer not null,
  operation text not null,
  label text,
  model text,
  state text not null,
  turns integer,
  duration_ms integer,
  input_tokens integer,
  output_tokens integer,
  cache_read_tokens integer,
  cache_write_tokens integer,
  cost_usd real,
  cost_known integer,
  terminal_reason text,
  started_at text not null,
  ended_at text,
  uploaded_at text
);
create index calls_run on calls (run_id);

create table run_files (
  run_id text not null references runs (id) on delete cascade,
  path text not null,
  lines_added integer,
  lines_removed integer,
  reviewed integer not null,
  primary key (run_id, path)
);

create table run_findings (
  run_id text not null references runs (id) on delete cascade,
  severity text not null,
  topic text not null,
  count integer not null,
  primary key (run_id, severity, topic)
);
