-- Idempotent commerce ledger writes for Stripe refund webhook retries.
-- NULL correlation/refund IDs remain distinct under PostgreSQL UNIQUE semantics.
drop index if exists public.refund_events_stripe_refund_uidx;

create unique index if not exists refund_events_stripe_refund_idempotency_uidx
  on public.refund_events (stripe_refund_id);

create unique index if not exists escrow_events_order_type_correlation_uidx
  on public.escrow_events (order_id, event_type, correlation_id);
