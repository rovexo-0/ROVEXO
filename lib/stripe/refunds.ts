import { createAdminClient } from "@/lib/supabase/admin";
import { getStripeClient, isStripeConfigured } from "@/lib/stripe/server";
import { applyOrderRefundLifecycle } from "@/lib/orders/refund-lifecycle.server";
import { mapStripeRefundStatus } from "@/lib/orders/refund-status";
import { CommerceEngine } from "@/lib/commerce-engine";
import { holdSellerSaleForRefund } from "@/lib/wallet/sales";

async function reconcileSellerFundsForRefund(input: {
  order: {
    id: string;
    order_number: string;
    buyer_id: string;
    seller_id: string;
    total: number;
  };
  refundId: string;
  refundedAmount: number;
  stripeStatus: string | null | undefined;
}): Promise<void> {
  const status = mapStripeRefundStatus(input.stripeStatus);
  const fullRefund = input.refundedAmount >= Number(input.order.total) - 0.01;

  if (status === "completed" && fullRefund) {
    await CommerceEngine.refundSeller({
      orderId: input.order.id,
      sellerId: input.order.seller_id,
      buyerId: input.order.buyer_id,
      refundType: "full",
      amount: input.refundedAmount,
      stripeRefundId: input.refundId,
      reason: "stripe_refund_completed",
      correlationId: input.refundId,
    });
    return;
  }

  // Pending, failed, or partial refunds are not permission to debit the seller.
  // Keep escrow blocked until the full refund or a manual partial allocation is resolved.
  await holdSellerSaleForRefund(input.order.order_number, input.order.seller_id);
  await CommerceEngine.holdForClaim({
    orderId: input.order.id,
    reason: fullRefund ? "stripe_refund_not_completed" : "partial_refund_requires_seller_allocation_review",
    claimType: fullRefund ? "refund_pending" : "partial_refund",
    correlationId: input.refundId,
  });
}

export async function createOrderStripeRefund(
  orderId: string,
  options?: { notifySeller?: boolean },
): Promise<
  | { refundId: string; refundedAmount?: number; refundedAt?: string; skipped?: boolean }
  | { error: string; skipped?: boolean }
> {
  const admin = createAdminClient();
  const { data: order } = await admin
    .from("orders")
    .select("id, order_number, stripe_payment_intent_id, stripe_refund_id, refund_status, refund_completed_at, refunded_amount, total, buyer_id, seller_id")
    .eq("id", orderId)
    .maybeSingle();

  if (!order) {
    return { error: "Order not found." };
  }

  if (order.stripe_refund_id) {
    const refundedAmount = Number(order.refunded_amount ?? order.total);
    await reconcileSellerFundsForRefund({
      order,
      refundId: order.stripe_refund_id,
      refundedAmount,
      stripeStatus: order.refund_status === "completed" ? "succeeded" : order.refund_status,
    });
    return {
      refundId: order.stripe_refund_id,
      refundedAmount,
      refundedAt: order.refund_status === "completed" ? order.refund_completed_at ?? undefined : undefined,
    };
  }

  if (!order.stripe_payment_intent_id) {
    if (!isStripeConfigured()) {
      const refundId = `dev-refund-${orderId}`;
      const refundedAmount = Number(order.total);
      await reconcileSellerFundsForRefund({
        order,
        refundId,
        refundedAmount,
        stripeStatus: "succeeded",
      });
      await applyOrderRefundLifecycle({
        orderId,
        refundId,
        amount: refundedAmount,
        stripeStatus: "succeeded",
        paymentMethod: "Original payment method",
        notifySeller: options?.notifySeller,
      });
      const { data: updated } = await admin.from("orders").select("refund_completed_at").eq("id", orderId).maybeSingle();
      return {
        refundId,
        refundedAmount,
        refundedAt: updated?.refund_completed_at ?? new Date().toISOString(),
        skipped: true,
      };
    }
    return { error: "No payment intent found for this order." };
  }

  if (!isStripeConfigured()) {
    const refundId = `dev-refund-${orderId}`;
    const refundedAmount = Number(order.total);
    await reconcileSellerFundsForRefund({
      order,
      refundId,
      refundedAmount,
      stripeStatus: "succeeded",
    });
    await applyOrderRefundLifecycle({
      orderId,
      refundId,
      amount: refundedAmount,
      stripeStatus: "succeeded",
      paymentMethod: "Original payment method",
      notifySeller: options?.notifySeller,
    });
    const { data: updated } = await admin.from("orders").select("refund_completed_at").eq("id", orderId).maybeSingle();
    return {
      refundId,
      refundedAmount,
      refundedAt: updated?.refund_completed_at ?? new Date().toISOString(),
      skipped: true,
    };
  }

  const stripe = getStripeClient();
  const refund = await stripe.refunds.create(
    {
      payment_intent: order.stripe_payment_intent_id,
      reason: "requested_by_customer",
      metadata: { orderId, orderNumber: order.order_number },
    },
    { idempotencyKey: `order-refund-${orderId}` },
  );

  const refundedAmount = Math.round(refund.amount) / 100;
  await reconcileSellerFundsForRefund({
    order,
    refundId: refund.id,
    refundedAmount,
    stripeStatus: refund.status,
  });
  const status = await applyOrderRefundLifecycle({
    orderId,
    refundId: refund.id,
    amount: refundedAmount,
    stripeStatus: refund.status,
    paymentMethod: "Original payment method",
    notifySeller: options?.notifySeller,
  });

  const { data: updated } = await admin
    .from("orders")
    .select("refund_completed_at")
    .eq("id", orderId)
    .maybeSingle();

  return {
    refundId: refund.id,
    refundedAmount,
    refundedAt: status === "completed" ? updated?.refund_completed_at ?? new Date().toISOString() : undefined,
  };
}
