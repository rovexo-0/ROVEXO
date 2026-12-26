-- Durable Stripe webhook idempotency.
-- No raw webhook payloads or payment data are persisted in this table.
create table if not exists public.stripe_webhook_events (
  event_id text primary key,
  event_type text not null,
  status text not null check (status in ('processing', 'processed', 'failed')),
  attempts integer not null default 1 check (attempts > 0),
  locked_at timestamptz,
  processed_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists stripe_webhook_events_status_locked_idx
  on public.stripe_webhook_events (status, locked_at);

alter table public.stripe_webhook_events enable row level security;

create or replace function public.claim_stripe_webhook_event(
  p_event_id text,
  p_event_type text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  claimed boolean := false;
begin
  insert into public.stripe_webhook_events (
    event_id, event_type, status, attempts, locked_at, created_at, updated_at
  )
  values (p_event_id, p_event_type, 'processing', 1, now(), now(), now())
  on conflict (event_id) do update
    set status = 'processing',
        attempts = public.stripe_webhook_events.attempts + 1,
        locked_at = now(),
        last_error = null,
        updated_at = now()
    where public.stripe_webhook_events.status = 'failed'
       or (
         public.stripe_webhook_events.status = 'processing'
         and public.stripe_webhook_events.locked_at < now() - interval '5 minutes'
       )
  returning true into claimed;

  return coalesce(claimed, false);
end;
$$;

create or replace function public.complete_stripe_webhook_event(p_event_id text)
returns void
language sql
security definer
set search_path = public
as $$
  update public.stripe_webhook_events
     set status = 'processed',
         processed_at = now(),
         locked_at = null,
         last_error = null,
         updated_at = now()
   where event_id = p_event_id
     and status = 'processing';
$$;

create or replace function public.fail_stripe_webhook_event(
  p_event_id text,
  p_error text
)
returns void
language sql
security definer
set search_path = public
as $$
  update public.stripe_webhook_events
     set status = 'failed',
         locked_at = null,
         last_error = left(coalesce(p_error, 'Unknown webhook processing error'), 1000),
         updated_at = now()
   where event_id = p_event_id
     and status = 'processing';
$$;

revoke all on public.stripe_webhook_events from anon, authenticated;
revoke all on function public.claim_stripe_webhook_event(text, text) from public, anon, authenticated;
revoke all on function public.complete_stripe_webhook_event(text) from public, anon, authenticated;
revoke all on function public.fail_stripe_webhook_event(text, text) from public, anon, authenticated;
grant select, insert, update on public.stripe_webhook_events to service_role;
grant execute on function public.claim_stripe_webhook_event(text, text) to service_role;
grant execute on function public.complete_stripe_webhook_event(text) to service_role;
grant execute on function public.fail_stripe_webhook_event(text, text) to service_role;
