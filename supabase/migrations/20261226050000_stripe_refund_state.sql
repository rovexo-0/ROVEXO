-- Durable per-refund state and monotonic order-level refund aggregation.
-- Stripe may deliver refund.created/refund.updated/charge.refunded out of order.
-- This table is a current-state projection keyed by the Stripe refund ID; the
-- existing refund_events table remains the append-only seller refund ledger.

create table if not exists public.stripe_refund_state (
  stripe_refund_id text primary key,
  order_id uuid not null references public.orders(id) on delete cascade,
  buyer_id uuid references public.profiles(id) on delete set null,
  seller_id uuid references public.profiles(id) on delete set null,
  refund_type text not null check (refund_type in ('full', 'partial', 'shipping')),
  amount numeric(12,2) not null check (amount > 0),
  status text not null check (status in ('pending', 'processing', 'completed', 'failed')),
  stripe_event_created_at timestamptz not null,
  stripe_event_id text not null,
  is_legacy boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists stripe_refund_state_order_status_idx
  on public.stripe_refund_state(order_id, status);

-- Preserve pre-migration order refund holds. Rows without a Stripe refund ID
-- receive a synthetic legacy key and remain blocked until manually reconciled.
do $$
begin
  if exists (
    select stripe_refund_id
      from public.orders
     where stripe_refund_id is not null
       and refund_status in ('cancellation_requested', 'initiated', 'processing', 'completed')
     group by stripe_refund_id
    having count(*) > 1
  ) then
    raise exception 'Duplicate legacy order Stripe refund IDs exist; reconcile orders before refund-state backfill';
  end if;
end;
$$;

insert into public.stripe_refund_state (
  stripe_refund_id, order_id, buyer_id, seller_id, refund_type,
  amount, status, stripe_event_created_at, stripe_event_id, is_legacy
)
select
  coalesce(nullif(o.stripe_refund_id, ''), 'legacy-order-' || o.id::text),
  o.id,
  o.buyer_id,
  o.seller_id,
  case when coalesce(o.refunded_amount, 0) >= o.total - 0.01 then 'full' else 'partial' end,
  greatest(coalesce(o.refunded_amount, 0), 0.01),
  case when o.refund_status = 'completed' then 'completed' else 'processing' end,
  coalesce(o.refund_last_updated, o.refund_created_at, o.updated_at, now()),
  'legacy-backfill:' || o.id::text,
  true
from public.orders o
where o.refund_status in ('cancellation_requested', 'initiated', 'processing', 'completed')
on conflict (stripe_refund_id) do nothing;

alter table public.stripe_refund_state enable row level security;
revoke all on public.stripe_refund_state from public, anon, authenticated;
grant select, insert, update on public.stripe_refund_state to service_role;

create or replace function public.sync_stripe_refund_state_atomic(
  p_stripe_refund_id text,
  p_order_id uuid,
  p_buyer_id uuid,
  p_seller_id uuid,
  p_refund_type text,
  p_amount numeric,
  p_status text,
  p_stripe_event_id text,
  p_stripe_event_created_at timestamptz,
  p_cumulative_refunded_amount numeric default null
)
returns table (
  order_refund_status text,
  order_refunded_amount numeric,
  is_fully_refunded boolean,
  current_refund_status text
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.orders%rowtype;
  v_existing public.stripe_refund_state%rowtype;
  v_completed_amount numeric(12,2);
  v_refunded_amount numeric(12,2);
  v_has_processing boolean;
  v_has_failed boolean;
  v_status text;
  v_current_refund_status text;
begin
  if nullif(trim(p_stripe_refund_id), '') is null
     or p_order_id is null
     or p_refund_type not in ('full', 'partial', 'shipping')
     or p_amount is null
     or round(p_amount, 2) <= 0
     or p_status not in ('pending', 'processing', 'completed', 'failed')
     or nullif(trim(p_stripe_event_id), '') is null
     or p_stripe_event_created_at is null
     or (p_cumulative_refunded_amount is not null and p_cumulative_refunded_amount < 0) then
    raise exception 'Invalid Stripe refund state input';
  end if;

  select * into v_order
    from public.orders
   where id = p_order_id
     and buyer_id = p_buyer_id
     and seller_id = p_seller_id
   for update;

  if not found then
    raise exception 'Refund order ownership does not match';
  end if;

  if round(p_amount, 2) > v_order.total + 0.01
     or (
       p_cumulative_refunded_amount is not null
       and p_cumulative_refunded_amount > v_order.total + 0.01
     ) then
    raise exception 'Stripe refund amount exceeds the order total';
  end if;

  select * into v_existing
    from public.stripe_refund_state
   where stripe_refund_id = p_stripe_refund_id
   for update;

  if found then
    if v_existing.order_id <> p_order_id
       or (
         not v_existing.is_legacy
         and abs(v_existing.amount - round(p_amount, 2)) > 0.01
       ) then
      raise exception 'Stripe refund ID is already associated with different order data';
    end if;

    if v_existing.is_legacy then
      -- The first matching Stripe event upgrades a legacy backfill marker to
      -- a real refund record. Keep a legacy completed state terminal, but allow
      -- an in-progress legacy state to resolve from the matching refund ID.
      update public.stripe_refund_state
         set amount = round(p_amount, 2),
             refund_type = p_refund_type,
             status = case when v_existing.status = 'completed' then 'completed' else p_status end,
             stripe_event_created_at = p_stripe_event_created_at,
             stripe_event_id = p_stripe_event_id,
             is_legacy = false,
             updated_at = now()
       where stripe_refund_id = p_stripe_refund_id;
    elsif v_existing.status not in ('completed', 'failed')
       and (
         p_stripe_event_created_at > v_existing.stripe_event_created_at
         or (
           p_stripe_event_created_at = v_existing.stripe_event_created_at
           and (
             p_status in ('completed', 'failed')
             or p_stripe_event_id > v_existing.stripe_event_id
           )
         )
       ) then
      update public.stripe_refund_state
         set status = p_status,
             stripe_event_created_at = p_stripe_event_created_at,
             stripe_event_id = p_stripe_event_id,
             updated_at = now()
       where stripe_refund_id = p_stripe_refund_id;
    end if;
  else
    insert into public.stripe_refund_state (
      stripe_refund_id, order_id, buyer_id, seller_id, refund_type,
      amount, status, stripe_event_created_at, stripe_event_id
    )
    values (
      p_stripe_refund_id, p_order_id, p_buyer_id, p_seller_id, p_refund_type,
      round(p_amount, 2), p_status, p_stripe_event_created_at, p_stripe_event_id
    );
  end if;

  select status into v_current_refund_status
    from public.stripe_refund_state
   where stripe_refund_id = p_stripe_refund_id;

  select
    coalesce(sum(amount) filter (where status = 'completed'), 0),
    coalesce(bool_or(status in ('pending', 'processing')), false),
    coalesce(bool_or(status = 'failed'), false)
    into v_completed_amount, v_has_processing, v_has_failed
    from public.stripe_refund_state
   where order_id = p_order_id;

  v_refunded_amount := least(
    v_order.total,
    greatest(
      coalesce(v_order.refunded_amount, 0),
      v_completed_amount,
      coalesce(p_cumulative_refunded_amount, 0)
    )
  );

  if v_refunded_amount >= v_order.total - 0.01 then
    v_status := 'completed';
  elsif v_has_processing then
    v_status := 'processing';
  elsif v_refunded_amount > 0 then
    -- A completed partial or legacy refund state remains a payout hold until
    -- the seller-side allocation has been reconciled, even when another refund failed.
    v_status := 'completed';
  elsif v_has_failed then
    v_status := 'failed';
  else
    v_status := 'processing';
  end if;

  update public.orders
     set stripe_refund_id = p_stripe_refund_id,
         refunded_amount = v_refunded_amount,
         refund_status = v_status,
         refund_created_at = coalesce(refund_created_at, now()),
         refund_completed_at = case
           when v_refunded_amount >= v_order.total - 0.01 and v_status = 'completed'
             then coalesce(refund_completed_at, now())
           else refund_completed_at
         end,
         refunded_at = case
           when v_refunded_amount >= v_order.total - 0.01 and v_status = 'completed'
             then coalesce(refunded_at, now())
           else refunded_at
         end,
         refund_failure_reason = case when v_status = 'failed' then 'Stripe refund failed.' else null end,
         refund_last_updated = now()
   where id = p_order_id;

  if v_status in ('processing', 'completed') or v_refunded_amount > 0 then
    -- Persist the seller payout hold in the same transaction as refund state
    -- and order aggregate updates. Payout claim/complete RPCs also recheck the
    -- refund projection to close the external-transfer race window.
    update public.wallet_transactions
       set payout_hold = true,
           payout_available_at = null
     where user_id = v_order.seller_id
       and order_number = v_order.order_number
       and type = 'sale'
       and status <> 'refunded';
  end if;

  return query
    select
      v_status,
      v_refunded_amount,
      (v_refunded_amount >= v_order.total - 0.01),
      v_current_refund_status;
end;
$$;

revoke all on function public.sync_stripe_refund_state_atomic(
  text, uuid, uuid, uuid, text, numeric, text, text, timestamptz, numeric
) from public, anon, authenticated;

grant execute on function public.sync_stripe_refund_state_atomic(
  text, uuid, uuid, uuid, text, numeric, text, text, timestamptz, numeric
) to service_role;
