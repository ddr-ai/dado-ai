-- Dado: Supabase schema. Run this once in the Supabase SQL editor (Dashboard -> SQL Editor -> New query).
-- Every table is per-user with Row Level Security: a signed-in user can only read and write rows where user_id = auth.uid().
-- Secrets (API keys, OAuth tokens) are encrypted in the browser (AES-GCM, PBKDF2 passphrase) and arrive here as ciphertext in secrets_enc.

create or replace function public.dado_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := coalesce(new.updated_at, now());
  return new;
end $$;

do $$
declare t text;
begin
  foreach t in array array['connectors','provider_keys','skills','conversations','messages','projects','project_files','routing','user_meta'] loop
    execute format($f$
      create table if not exists public.%1$I (
        user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
        id text not null,
        data jsonb not null default '{}'::jsonb,
        secrets_enc text,
        conversation_id text,
        project_id text,
        created_at timestamptz not null default now(),
        updated_at timestamptz not null default now(),
        primary key (user_id, id)
      );
      alter table public.%1$I enable row level security;
      drop policy if exists "own rows select" on public.%1$I;
      drop policy if exists "own rows insert" on public.%1$I;
      drop policy if exists "own rows update" on public.%1$I;
      drop policy if exists "own rows delete" on public.%1$I;
      create policy "own rows select" on public.%1$I for select to authenticated using (auth.uid() = user_id);
      create policy "own rows insert" on public.%1$I for insert to authenticated with check (auth.uid() = user_id);
      create policy "own rows update" on public.%1$I for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
      create policy "own rows delete" on public.%1$I for delete to authenticated using (auth.uid() = user_id);
      drop trigger if exists dado_touch on public.%1$I;
      create trigger dado_touch before insert or update on public.%1$I for each row execute function public.dado_touch();
    $f$, t);
  end loop;
end $$;

create index if not exists messages_conversation_idx on public.messages (user_id, conversation_id);
create index if not exists project_files_project_idx on public.project_files (user_id, project_id);

-- Explicit grants (Supabase sets these by default; repeated here so the script also works on a fresh database).
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.connectors, public.provider_keys, public.skills, public.conversations,
  public.messages, public.projects, public.project_files, public.routing, public.user_meta to authenticated;
