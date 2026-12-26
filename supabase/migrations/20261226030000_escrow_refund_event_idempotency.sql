-- Idempotent commerce ledger writes for Stripe refund webhook retries.
-- NULL correlation/refund IDs remain distinct under PostgreSQL UNIQUE semantics.

do $$
begin
  if exists (
    select stripe_refund_id
      from public.refund_events
     where stripe_refund_id is not null
     group by stripe_refund_id
    having count(*) > 1
  ) then
    raise exception 'Duplicate Stripe refund IDs exist in refund_events; reconcile before applying idempotency indexes';
  end if;

  if exists (
    select order_id, event_type, correlation_id
      from public.escrow_events
     where correlation_id is not null
     group by order_id, event_type, correlation_id
    having count(*) > 1
  ) then
    raise exception 'Duplicate escrow event correlation IDs exist; reconcile before applying idempotency indexes';
  end if;
end;
$$;

-- Replace the legacy refund-ID-only index only after duplicate preflight succeeds.
drop index if exists public.refund_events_stripe_refund_uidx;

create unique index if not exists refund_events_stripe_refund_idempotency_uidx
  on public.refund_events (stripe_refund_id);

create unique index if not exists escrow_events_order_type_correlation_uidx
  on public.escrow_events (order_id, event_type, correlation_id);
