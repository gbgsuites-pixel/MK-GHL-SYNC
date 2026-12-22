-- VA-3380: Mary Kay Sync GHL app
-- Run in the Supabase SQL editor before deploying the feat/ghl-app branch.
-- Safe to run more than once.

-- One row per GHL location (sub-account) where the app is installed.
-- Tokens are encrypted by the backend (same AES-256-GCM envelope as client
-- credentials) and never returned by the API.
create table if not exists public.ghl_app_installations (
  location_id text primary key,
  company_id text,
  install_type text not null default 'Location'
    check (install_type in ('Location', 'Company')),
  encrypted_tokens text,
  token_expires_at timestamptz,
  scopes text,
  status text not null default 'installed'
    check (status in ('installed', 'uninstalled')),
  installed_at timestamptz not null default now(),
  uninstalled_at timestamptz,
  updated_at timestamptz not null default now()
);

create index if not exists ghl_app_installations_company_idx
  on public.ghl_app_installations (company_id);

-- Sync Now requests. One worker runs them one at a time.
create table if not exists public.sync_queue (
  id uuid primary key default gen_random_uuid(),
  client_id uuid not null references public.integration_clients (id) on delete cascade,
  location_id text,
  source text not null default 'client'
    check (source in ('client', 'admin')),
  status text not null default 'queued'
    check (status in ('queued', 'running', 'completed', 'failed', 'cancelled')),
  error text,
  requested_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);

create index if not exists sync_queue_status_idx
  on public.sync_queue (status, requested_at);

create index if not exists sync_queue_client_idx
  on public.sync_queue (client_id, requested_at desc);

create or replace function public.set_ghl_app_installations_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists ghl_app_installations_updated_at on public.ghl_app_installations;
create trigger ghl_app_installations_updated_at
before update on public.ghl_app_installations
for each row execute function public.set_ghl_app_installations_updated_at();

-- Backend-only tables: no browser access.
alter table public.ghl_app_installations enable row level security;
alter table public.sync_queue enable row level security;
revoke all on table public.ghl_app_installations from anon, authenticated;
revoke all on table public.sync_queue from anon, authenticated;
grant all on table public.ghl_app_installations to service_role;
grant all on table public.sync_queue to service_role;
