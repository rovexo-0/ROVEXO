-- Idempotent commerce ledger writes for Stripe refund webhook retries.
-- NULL correlation IDs remain distinct; refund/escrow operations pass stable Stripe IDs.
create unique index if not exists escrow_events_order_type_correlation_uidx
  on public.escrow_events (order_id, event_type, correlation_id);
