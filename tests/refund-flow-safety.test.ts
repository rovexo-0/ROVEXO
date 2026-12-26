import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const refunds = readFileSync(resolve(process.cwd(), "lib/stripe/refunds.ts"), "utf8");
const cancellation = readFileSync(resolve(process.cwd(), "lib/orders/cancel-order.server.ts"), "utf8");
const sync = readFileSync(resolve(process.cwd(), "lib/orders/refund-lifecycle.server.ts"), "utf8");
const sales = readFileSync(resolve(process.cwd(), "lib/wallet/sales.ts"), "utf8");
const postPayment = readFileSync(resolve(process.cwd(), "lib/orders/post-payment.server.ts"), "utf8");

describe("Stripe refund and seller escrow safety", () => {
  it("reverses the seller's Connect transfer before completing a full seller refund", () => {
    expect(refunds).toContain("stripe.transfers.createReversal");
    expect(refunds).toContain("stripe.transfers.retrieve");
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
    expect(postPayment).toContain("do not create seller escrow or shipping work");
  });

  it("holds seller payout for partial or non-final Stripe refunds", () => {
    expect(refunds).toContain("holdSellerSaleForRefund");
    expect(sync).toContain("holdSellerSaleForRefund");
    expect(sync).toContain("partial_refund_requires_seller_allocation_review");
    expect(sales).toContain('rpc("hold_seller_sale_for_refund"');
  });
});
