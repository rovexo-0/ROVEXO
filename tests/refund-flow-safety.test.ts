import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const refunds = readFileSync(resolve(process.cwd(), "lib/stripe/refunds.ts"), "utf8");
const cancellation = readFileSync(resolve(process.cwd(), "lib/orders/cancel-order.server.ts"), "utf8");
const sync = readFileSync(resolve(process.cwd(), "lib/orders/refund-lifecycle.server.ts"), "utf8");
const sales = readFileSync(resolve(process.cwd(), "lib/wallet/sales.ts"), "utf8");
const postPayment = readFileSync(resolve(process.cwd(), "lib/orders/post-payment.server.ts"), "utf8");
const refundStateMigration = readFileSync(resolve(process.cwd(), "supabase/migrations/20261226050000_stripe_refund_state.sql"), "utf8");
const webhookHandler = readFileSync(resolve(process.cwd(), "lib/stripe/webhook-handler.ts"), "utf8");
const settlement = readFileSync(resolve(process.cwd(), "lib/commerce-engine/settlement.ts"), "utf8");
const escrow = readFileSync(resolve(process.cwd(), "lib/commerce-engine/escrow.ts"), "utf8");

describe("Stripe refund and seller escrow safety", () => {
  it("reverses the seller's Connect transfer before completing a full seller refund", () => {
    expect(sales).toContain("stripe.transfers.createReversal");
    expect(sales).toContain("stripe.transfers.retrieve");
    expect(refunds).toContain("await reconcileSellerFundsForRefund");
    expect(refunds.indexOf("await reconcileSellerFundsForRefund")).toBeLessThan(
      refunds.indexOf("const status = await applyOrderRefundLifecycle"),
    );
  });

  it("does not finalize order cancellation while the buyer refund is still processing", () => {
    expect(cancellation).toContain("if (!refundResult.refundedAt)");
    expect(cancellation).toContain("order remains on hold");
  });

  it("does not create seller escrow or shipping work after a full refund completed first", () => {
    expect(postPayment).toContain('row.refund_status === "completed"');
    expect(postPayment).toContain("Number(row.refunded_amount ?? 0) >= Number(row.total ?? 0) - 0.01");
    expect(postPayment).toContain("completed before payment fulfillment retries");
  });

  it("aggregates distinct Stripe refund IDs atomically and fences out-of-order webhook events", () => {
    expect(refundStateMigration).toContain("create table if not exists public.stripe_refund_state");
    expect(refundStateMigration).toContain("stripe_refund_id text primary key");
    expect(refundStateMigration).toContain("p_stripe_event_created_at > v_existing.stripe_event_created_at");
    expect(refundStateMigration).toContain("v_existing.status not in ('completed', 'failed')");
    expect(refundStateMigration).toContain("sum(amount) filter (where status = 'completed')");
    expect(refundStateMigration).toContain("p_cumulative_refunded_amount");
    expect(refundStateMigration).toContain("refund_status = v_status");
  });

  it("backfills legacy refund holds without allowing old events to clear them", () => {
    expect(refundStateMigration).toContain("legacy-order-");
    expect(refundStateMigration).toContain("is_legacy boolean not null default false");
    expect(refundStateMigration).toContain("v_existing.is_legacy");
    expect(refundStateMigration).toContain("not v_existing.is_legacy");
    expect(refundStateMigration).toContain("v_existing.status not in ('completed', 'failed')");
  });

  it("passes individual refund amounts and separate cumulative charge totals", () => {
    expect(webhookHandler).toContain("stripeEventId: event.id");
    expect(webhookHandler).toContain("stripeEventCreatedAt: new Date(event.created * 1000).toISOString()");
    expect(webhookHandler).toContain("amount: Math.round(refund.amount) / 100");
    expect(webhookHandler).toContain("cumulativeRefundedAmount:");
    expect(webhookHandler).toContain("for (const refund of refunds)");
    expect(webhookHandler).not.toContain("const refund = charge.refunds?.data[0]");
    expect(webhookHandler).not.toContain("amount: Math.round(charge.amount_refunded ?? refund.amount) / 100");
    expect(sync).toContain("existing.refund_completed_at ?? now");
  });

  it("keeps partial refund IDs blocking payouts and releases only failed-only refunds", () => {
    expect(sync).toContain('"sync_stripe_refund_state_atomic"');
    expect(sync).toContain(".rpc(");
    expect(sync).toContain("refundState.current_refund_status");
    expect(sync).toContain("aggregateRefundedAmount");
    expect(sync).toContain("CommerceEngine.releaseHoldForClaim");
    expect(escrow).toContain('.from("stripe_refund_state")');
    expect(escrow).toContain('.in("status", ["pending", "processing", "completed"])');
    expect(settlement).toContain('.from("stripe_refund_state")');
    expect(settlement).toContain("Unable to verify per-refund Stripe state before payout");
  });

  it("holds seller payout for partial or non-final Stripe refunds", () => {
    expect(refunds).toContain("holdSellerSaleForRefund");
    expect(sync).toContain("holdSellerSaleForRefund");
    expect(sync).toContain("partial_refund_requires_seller_allocation_review");
    expect(sales).toContain('rpc("hold_seller_sale_for_refund"');
  });
});
