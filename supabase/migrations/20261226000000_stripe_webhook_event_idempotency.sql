-- Durable Stripe webhook idempotency.
-- No raw webhook payloads or payment data are persisted in this table.
create table if not exists public.stripe_webhook_events (
  event_id text primary key,
  event_type text not null,
  status text not null check (status in ('processing', 'processed', 'failed')),
  attempts integer not null default 1 check (attempts > 0),
  locked_at timestamptz,
  claim_token uuid,
  processed_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.stripe_webhook_events
  add column if not exists claim_token uuid;

create index if not exists stripe_webhook_events_status_locked_idx
  on public.stripe_webhook_events (status, locked_at);

alter table public.stripe_webhook_events enable row level security;

drop function if exists public.claim_stripe_webhook_event(text, text);
drop function if exists public.complete_stripe_webhook_event(text);
drop function if exists public.fail_stripe_webhook_event(text, text);
drop function if exists public.renew_stripe_webhook_event(text, uuid);

create function public.claim_stripe_webhook_event(
  p_event_id text,
  p_event_type text
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_claim_token uuid := gen_random_uuid();
  v_claimed_token uuid;
begin
  insert into public.stripe_webhook_events (
    event_id, event_type, status, attempts, locked_at, claim_token, created_at, updated_at
  )
  values (p_event_id, p_event_type, 'processing', 1, now(), v_claim_token, now(), now())
  on conflict (event_id) do update
    set status = 'processing',
        attempts = public.stripe_webhook_events.attempts + 1,
        locked_at = now(),
        claim_token = excluded.claim_token,
        last_error = null,
        updated_at = now()
    where public.stripe_webhook_events.status = 'failed'
       or (
         public.stripe_webhook_events.status = 'processing'
         and public.stripe_webhook_events.locked_at < now() - interval '5 minutes'
       )
  returning claim_token into v_claimed_token;

  return v_claimed_token;
end;
$$;

create function public.renew_stripe_webhook_event(
  p_event_id text,
  p_claim_token uuid
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.stripe_webhook_events
     set locked_at = now()
   where event_id = p_event_id
     and claim_token = p_claim_token
     and status = 'processing';
  return found;
end;
$$;

create function public.complete_stripe_webhook_event(
  p_event_id text,
  p_claim_token uuid
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.stripe_webhook_events
     set status = 'processed',
         processed_at = now(),
         locked_at = null,
         claim_token = null,
         last_error = null,
         updated_at = now()
   where event_id = p_event_id
     and status = 'processing'
     and claim_token = p_claim_token;
  return found;
end;
$$;

create function public.fail_stripe_webhook_event(
  p_event_id text,
  p_claim_token uuid,
  p_error text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.stripe_webhook_events
     set status = 'failed',
         locked_at = null,
         claim_token = null,
         last_error = left(coalesce(p_error, 'Unknown webhook processing error'), 1000),
         updated_at = now()
   where event_id = p_event_id
     and status = 'processing'
     and claim_token = p_claim_token;
  return found;
end;
$$;

revoke all on public.stripe_webhook_events from anon, authenticated;
revoke all on function public.claim_stripe_webhook_event(text, text) from public, anon, authenticated;
revoke all on function public.complete_stripe_webhook_event(text, uuid) from public, anon, authenticated;
revoke all on function public.renew_stripe_webhook_event(text, uuid) from public, anon, authenticated;
revoke all on function public.fail_stripe_webhook_event(text, uuid, text) from public, anon, authenticated;
grant select, insert, update on public.stripe_webhook_events to service_role;
grant execute on function public.claim_stripe_webhook_event(text, text) to service_role;
grant execute on function public.complete_stripe_webhook_event(text, uuid) to service_role;
grant execute on function public.renew_stripe_webhook_event(text, uuid) to service_role;
grant execute on function public.fail_stripe_webhook_event(text, uuid, text) to service_role;
