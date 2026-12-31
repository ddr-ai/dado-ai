-- Dado Builder memory: a separate Supabase project that stores what the builder learns from errors.
create table if not exists public.builder_lessons (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id text not null,
  kind text not null default 'error_fix',
  target text,
  signature text,
  error text,
  lesson text not null,
  fix_summary text,
  tags text[] default '{}',
  hits int not null default 0,
  successes int not null default 0,
  failures int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);
create table if not exists public.builder_errors (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id text not null,
  run_id text,
  project_id text,
  phase text,
  message text,
  file text,
  signature text,
  fixed boolean not null default false,
  lesson_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);
create table if not exists public.builder_runs (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  id text not null,
  project_id text,
  project_name text,
  target text,
  status text,
  errors int default 0,
  fixed int default 0,
  rounds int default 0,
  data jsonb default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);
create index if not exists builder_lessons_sig on public.builder_lessons(user_id, signature);
create index if not exists builder_errors_sig on public.builder_errors(user_id, signature);
do $$ declare t text; begin
  foreach t in array array['builder_lessons','builder_errors','builder_runs'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists own_rows on public.%I', t);
    execute format('create policy own_rows on public.%I for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid())', t);
    execute format('grant select, insert, update, delete on public.%I to authenticated', t);
  end loop;
end $$;
