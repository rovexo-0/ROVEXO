import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  resolve(process.cwd(), "supabase/migrations/20261226010000_atomic_wallet_and_connect_payouts.sql"),
  "utf8",
);
const refundStateMigration = readFileSync(
  resolve(process.cwd(), "supabase/migrations/20261226050000_stripe_refund_state.sql"),
  "utf8",
);
const payouts = readFileSync(resolve(process.cwd(), "lib/stripe/payouts.ts"), "utf8");
const sales = readFileSync(resolve(process.cwd(), "lib/wallet/sales.ts"), "utf8");
const store = readFileSync(resolve(process.cwd(), "lib/wallet/store.ts"), "utf8");
const escrow = readFileSync(resolve(process.cwd(), "lib/commerce-engine/escrow.ts"), "utf8");
const commerceLedger = readFileSync(resolve(process.cwd(), "lib/commerce-engine/ledger.ts"), "utf8");
const settlement = readFileSync(resolve(process.cwd(), "lib/commerce-engine/settlement.ts"), "utf8");
const withdrawalRoute = readFileSync(resolve(process.cwd(), "app/api/wallet/withdraw/route.ts"), "utf8");
const refundSales = sales.slice(sales.indexOf("export async function refundSellerForOrder"));

describe("wallet and Stripe Connect financial safety", () => {
  it("credits seller balance and sale ledger in one transaction with a per-order lock", () => {
    expect(migration).toContain("function public.credit_seller_sale_atomic");
    expect(migration).toContain("pg_advisory_xact_lock(hashtextextended(p_seller_id::text || ':wallet', 0))");
    expect(migration).toContain("The existing sale ledger is authoritative for webhook retries");
    expect(migration).toContain("v_payout_hold boolean := false");
    expect(migration).toContain("case when v_payout_hold then null else p_payout_available_at end");
    expect(migration).not.toContain("Existing seller sale ledger amount does not match");
    expect(migration).toContain("for update");
    expect(sales).toContain('rpc("credit_seller_sale_atomic"');
    expect(sales).toContain("sellerAmount: roundMoney(itemPrice)");
    expect(sales).not.toContain(".from(" + '"wallets"' + ").update");
  });

  it("claims due payouts and commits the wallet debit with the transfer ledger update atomically", () => {
    expect(migration).toContain("function public.claim_seller_payout");
    expect(migration).toContain("public.protection_cases pc");
    expect(migration).toContain("public.stripe_refund_state srs");
    expect(migration).toContain("public.refund_events re");
    expect(migration).toContain("v_order.status in ('cancelled', 'issue_open')");
    expect(refundStateMigration).toContain("set payout_hold = true");
    expect(refundStateMigration).toMatch(/set payout_hold = true,\\s*payout_available_at = null/);
    expect(migration).toContain("payout_attempt_key = coalesce");
    expect(migration).toContain("add column if not exists payout_transfer_id text");
    expect(migration).toContain("Duplicate seller payout attempt keys exist");
    expect(migration).toContain("wallet_transactions_payout_attempt_key_unique");
    expect(migration).toContain("payout_attempt_key = coalesce");
    expect(migration).toContain("payout_attempt_key = p_attempt_key");
    expect(migration).toContain("function public.record_seller_payout_transfer_attempt");
    expect(migration).toContain("In-flight Stripe payout must be fully reversed before seller refund");
    expect(migration).toContain("function public.complete_seller_payout");
    expect(migration).toContain("p_force boolean default false");
    expect(migration).toContain("payout_hold = false");
    expect(migration).toContain("set payout_hold = true");
    // The database claim itself rejects held payouts; application code then
    // re-reads the hold and claim token before initiating or reusing a transfer.
    expect(payouts).toContain(
      'select("payout_hold, payout_claim_token, payout_transfer_id, payout_attempt_key")',
    );
    expect(payouts).toContain("claimedSale.payout_hold");
    expect(payouts).toContain("Payout is blocked by an active refund or dispute hold.");
    expect(escrow).toContain('.in("refund_type", ["partial", "full"])');
    expect(escrow).toContain("completed_refund_requires_seller_ledger_reconciliation");
    // Verify the SQL transition itself: a pending sale is put on hold and
    // removed from payout eligibility even while a claim/transfer attempt exists.
    const refundHoldFunction = migration.slice(
      migration.indexOf("create or replace function public.hold_seller_sale_for_refund"),
    );
    expect(refundHoldFunction).toContain("v_sale.status = 'pending' and v_sale.stripe_transfer_id is null");
    expect(refundHoldFunction).toContain("set payout_available_at = null");
    expect(refundHoldFunction).toContain("payout_hold = true");
    expect(refundHoldFunction).toContain("where id = v_sale.id");
    expect(payouts).toContain("p_force: input.force ?? false");
    expect(migration).toContain("function public.complete_seller_payout");
    expect(migration).toContain("payout_claim_token is null");
    expect(migration).toContain("pending_balance = pending_balance - v_sale.amount");
    expect(migration).toContain("insert into public.escrow_events");
    expect(migration).toContain("on conflict (order_id, event_type, correlation_id) do nothing");
    expect(migration).toContain("Payout order does not match seller sale ledger");
    expect(payouts).toContain("p_order_id: input.orderId");
    expect(payouts).toContain("p_release_reason: input.releaseReason");
    expect(payouts).toContain('import("@/lib/commerce-engine/settlement")');
    expect(payouts).toContain("return releaseEligibleOrders()");
    expect(settlement).toContain('releaseReason: requireTimer ? "delivered_plus_24h" : "buyer_confirmed"');
    expect(settlement).toContain("payout committed; secondary escrow analytics/audit action failed");
    expect(payouts).toContain('rpc("claim_seller_payout"');
    expect(payouts).toContain('rpc("complete_seller_payout"');
    expect(payouts).toContain("claimedSale.payout_transfer_id");
    expect(payouts).toMatch(/\.rpc\(\s*"record_seller_payout_transfer_attempt"/);
    expect(payouts).toContain("claimedSale.payout_attempt_key");
    expect(payouts).toContain("Stripe payout transfer does not match the claimed seller sale.");
    expect(payouts).toContain("restore_reversed_seller_transfer_atomic");
    // The stable idempotency-key prefix is generated by the atomic DB claim,
    // persisted on the sale row, and protected by a partial unique index.
    expect(migration).toContain("'rovexo-sale-payout-' || p_sale_transaction_id::text");
    expect(migration).toContain("wallet_transactions_payout_attempt_key_unique");
    expect(migration).toContain("on public.wallet_transactions (payout_attempt_key)");
    expect(migration).toContain("where payout_attempt_key is not null");
  });

  it("does not let seller refunds race a claimed payout and makes refunds idempotent", () => {
    expect(migration).toContain("function public.refund_seller_sale_atomic");
    expect(migration).toContain("Seller payout is currently claimed");
    expect(migration).toContain("'completed', 'refund'");
    expect(sales).toContain('rpc("refund_seller_sale_atomic"');
  });

  it("requires full Stripe transfer reversal before marking a seller sale refunded", () => {
    expect(migration).toContain("Stripe transfer must be fully reversed before seller refund");
    expect(refundSales).toContain("stripe.transfers.createReversal");
    expect(refundSales).toContain("stripe.transfers.retrieve");
    expect(refundSales).toContain("rovexo-sale-refund-reversal-");
    expect(refundSales).toContain("const sellerAmount = roundMoney(Number(saleTx.amount))");
    expect(refundSales).toContain("saleTx.stripe_transfer_id ?? saleTx.payout_transfer_id");
    // Recover a lost transfer ID by replaying the original Stripe create call
    // with the durable attempt key, then persist the recovered ID before reversal.
    expect(refundSales).toContain("if (!externalTransferId && saleTx.status === \"pending\" && saleTx.payout_attempt_key)");
    expect(refundSales).toContain("stripe.transfers.create(");
    expect(refundSales).toContain("{ idempotencyKey: saleTx.payout_attempt_key }");
    expect(refundSales).toContain('"record_seller_payout_transfer_attempt"');
    expect(refundSales).toContain("p_attempt_key: saleTx.payout_attempt_key");
    expect(refundSales).toContain("Unable to persist recovered Stripe payout ID; seller refund remains blocked.");
    expect(refundSales).toContain("release in-flight seller payout claim for refund");
    expect(migration).toContain("In-flight Stripe payout must be fully reversed before seller refund");
  });

  it("reconciles reversed transfers without automatically resending them", () => {
    expect(migration).toContain("function public.restore_reversed_seller_transfer_atomic");
    expect(migration).toContain("set status = 'failed'");
    expect(payouts).toContain("stripe_transfer_id");
  });

  it("fails closed when refund or escrow ledger writes fail and verifies duplicates by stable IDs", () => {
    expect(commerceLedger).toContain("Unable to persist escrow event");
    expect(commerceLedger).toContain("Unable to verify duplicate escrow event");
    expect(commerceLedger).toContain("Unable to persist refund event");
    expect(commerceLedger).toContain("Unable to verify duplicate refund event");
  });

  it("fails closed when claim or refund state cannot be read before payout", () => {
    expect(settlement).toContain("Unable to verify protection-case state before payout");
    expect(settlement).toContain("Unable to verify refund state before payout");
    expect(settlement).toContain("payout eligibility verification failed; sale skipped");
    expect(settlement).toContain('["none", "failed"].includes(order.refund_status)');
  });

  it("does not release an escrow hold while a refund is pending, processing, or completed", () => {
    expect(escrow).toContain('!["none", "failed"].includes(order.refund_status)');
    expect(escrow).toContain("another_protection_case_remains_open");
    expect(escrow).toContain("Unable to verify remaining protection cases");
    expect(escrow).toContain('.in("status", ["pending", "processing", "completed"])');
    expect(escrow).toContain("Unable to verify refund state before releasing escrow");
    expect(escrow).toContain("Unable to release seller payout hold");
    expect(escrow).toContain("Retry it even");
    expect(escrow).toContain("correlationId: input.correlationId ?? input.orderId");
  });

  it("replaces encrypted bank details atomically and keeps manual withdrawals fail-closed", () => {
    expect(migration).toContain("function public.replace_wallet_bank_account_atomic");
    expect(store).toContain('rpc("replace_wallet_bank_account_atomic"');
    expect(store).toContain("export async function recordWithdrawal");
    expect(store).toContain("return null;");
    expect(withdrawalRoute).toContain("status: 503");
  });
});
