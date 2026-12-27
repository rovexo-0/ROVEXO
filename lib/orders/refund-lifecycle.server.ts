import "server-only";

import { createAdminClient } from "@/lib/supabase/admin";
import { CommerceEngine } from "@/lib/commerce-engine";
import { holdSellerSaleForRefund } from "@/lib/wallet/sales";
import {
  estimateRefundArrival,
  formatRefundReference,
  mapStripeRefundStatus,
  type OrderRefundStatus,
} from "@/lib/orders/refund-status";
import {
  notifyRefundCompleted,
  notifyRefundFailed,
  notifyRefundInitiated,
  notifySellerRefundInitiated,
} from "@/lib/orders/notifications";

type ApplyRefundLifecycleInput = {
  orderId: string;
  refundId: string;
  amount: number;
  stripeStatus?: string | null;
  paymentMethod?: string | null;
  failureReason?: string | null;
  notify?: boolean;
  notifySeller?: boolean;
};

export async function markOrderCancellationRequested(orderId: string): Promise<void> {
  const now = new Date().toISOString();
  const admin = createAdminClient();
  await admin
    .from("orders")
    .update({
      refund_status: "cancellation_requested",
      refund_last_updated: now,
    })
    .eq("id", orderId);
}

export async function applyOrderRefundLifecycle(input: ApplyRefundLifecycleInput): Promise<OrderRefundStatus> {
  const admin = createAdminClient();
  const now = new Date().toISOString();
  const mappedStatus = mapStripeRefundStatus(input.stripeStatus);
  const reference = formatRefundReference(input.refundId);
  const estimatedArrival = estimateRefundArrival(now);

  const { data: existing, error: existingError } = await admin
    .from("orders")
    .select(
      "id, order_number, buyer_id, seller_id, refund_status, refund_created_at, stripe_refund_id, total",
    )
    .eq("id", input.orderId)
    .maybeSingle();

  if (existingError) {
    throw new Error(`Unable to load order refund lifecycle: ${existingError.message}`);
  }
  if (!existing) {
    return "failed";
  }

  const previousStatus = (existing.refund_status as OrderRefundStatus | null) ?? "none";
  const createdAt = existing.refund_created_at ?? now;
  const completedAt =
    mappedStatus === "completed" ? existing.refund_completed_at ?? now : existing.refund_completed_at ?? null;

  const { error: updateError } = await admin
    .from("orders")
    .update({
      stripe_refund_id: input.refundId,
      refunded_amount: input.amount,
      refund_reference: reference,
      refund_status: mappedStatus,
      refund_created_at: createdAt,
      refund_completed_at: completedAt,
      refunded_at: completedAt,
      refund_payment_method: input.paymentMethod ?? "Original payment method",
      refund_estimated_arrival: mappedStatus === "completed" ? null : estimatedArrival,
      refund_failure_reason: mappedStatus === "failed" ? input.failureReason ?? "Refund could not be completed." : null,
      refund_last_updated: now,
    })
    .eq("id", input.orderId);

  if (updateError) {
    throw new Error(`Unable to persist order refund lifecycle: ${updateError.message}`);
  }

  if (input.notify === false) {
    return mappedStatus;
  }

  const [{ data: buyer }, { data: seller }] = await Promise.all([
    admin.from("profiles").select("email").eq("id", existing.buyer_id).maybeSingle(),
    admin.from("profiles").select("email").eq("id", existing.seller_id).maybeSingle(),
  ]);

  const amount = input.amount || Number(existing.total);
  const orderNumber = existing.order_number;

  if (
    mappedStatus === "initiated" ||
    mappedStatus === "processing" ||
    (mappedStatus === "completed" && !["initiated", "processing", "completed"].includes(previousStatus))
  ) {
    if (!["initiated", "processing", "completed"].includes(previousStatus)) {
      await notifyRefundInitiated({
        buyerId: existing.buyer_id,
        buyerEmail: buyer?.email ?? "",
        orderNumber,
        amount,
        reference,
      });
      if (input.notifySeller !== false) {
        await notifySellerRefundInitiated({
          sellerId: existing.seller_id,
          sellerEmail: seller?.email ?? "",
          orderNumber,
        });
      }
    }
  }

  if (mappedStatus === "completed" && previousStatus !== "completed") {
    await notifyRefundCompleted({
      buyerId: existing.buyer_id,
      buyerEmail: buyer?.email ?? "",
      orderNumber,
      amount,
      reference,
    });
  }

  if (mappedStatus === "failed" && previousStatus !== "failed") {
    await notifyRefundFailed({
      buyerId: existing.buyer_id,
      buyerEmail: buyer?.email ?? "",
      orderNumber,
    });
  }

  return mappedStatus;
}

export async function syncOrderRefundFromStripe(input: {
  paymentIntentId: string;
  refundId: string;
  amount: number;
  stripeStatus?: string | null;
  failureReason?: string | null;
  stripeEventId: string;
  stripeEventCreatedAt: string;
  cumulativeRefundedAmount?: number | null;
}): Promise<void> {
  const admin = createAdminClient();
  const { data: order, error: orderError } = await admin
    .from("orders")
    .select("id, order_number, buyer_id, seller_id, total, stripe_refund_id, refund_status")
    .eq("stripe_payment_intent_id", input.paymentIntentId)
    .maybeSingle();

  if (orderError) {
    throw new Error(`Unable to locate order for Stripe refund: ${orderError.message}`);
  }
  if (!order) return;

  const nextStatus = mapStripeRefundStatus(input.stripeStatus);
  const persistedStatus =
    nextStatus === "completed" ? "completed" : nextStatus === "failed" ? "failed" : "processing";
  const individualRefundType =
    Number(input.amount) >= Number(order.total) - 0.01 ? "full" : "partial";

  const { data: refundStateRows, error: refundStateError } = await admin.rpc(
    "sync_stripe_refund_state_atomic",
    {
      p_stripe_refund_id: input.refundId,
      p_order_id: order.id,
      p_buyer_id: order.buyer_id,
      p_seller_id: order.seller_id,
      p_refund_type: individualRefundType,
      p_amount: Number(input.amount),
      p_status: persistedStatus,
      p_stripe_event_id: input.stripeEventId,
      p_stripe_event_created_at: input.stripeEventCreatedAt,
      p_cumulative_refunded_amount: input.cumulativeRefundedAmount ?? null,
    },
  );

  if (refundStateError) {
    throw new Error(`Unable to reconcile Stripe refund state: ${refundStateError.message}`);
  }

  const refundState = Array.isArray(refundStateRows) ? refundStateRows[0] : refundStateRows;
  if (!refundState) {
    throw new Error("Stripe refund reconciliation returned no aggregate state.");
  }

  const aggregateStatus = refundState.order_refund_status as OrderRefundStatus;
  const aggregateRefundedAmount = Number(refundState.order_refunded_amount ?? 0);
  const isFullRefund = refundState.is_fully_refunded === true;
  const currentRefundStatus = refundState.current_refund_status as string | null;

  // Preserve an immutable per-refund ledger row once Stripe confirms that
  // individual refund. The mutable Stripe state projection handles pending /
  // failed transitions and out-of-order event reconciliation.
  if (currentRefundStatus === "completed") {
    await CommerceEngine.recordRefundEvent({
      orderId: order.id,
      buyerId: order.buyer_id,
      sellerId: order.seller_id,
      refundType: individualRefundType,
      amount: Number(input.amount),
      stripeRefundId: input.refundId,
      status: "completed",
      reason: input.failureReason ?? null,
      correlationId: input.refundId,
    });
  }

  if (isFullRefund) {
    // A cumulative charge.refunded event can complete an order refund made
    // from several partial Stripe refunds. Reverse seller proceeds once the
    // aggregate confirmed amount covers the order total.
    const { data: sale, error: saleError } = await admin
      .from("wallet_transactions")
      .select("status")
      .eq("user_id", order.seller_id)
      .eq("order_number", order.order_number)
      .eq("type", "sale")
      .maybeSingle();

    if (saleError) {
      throw new Error(`Unable to verify seller sale before full refund: ${saleError.message}`);
    }

    if (sale?.status !== "refunded") {
      await CommerceEngine.refundSeller({
        orderId: order.id,
        sellerId: order.seller_id,
        buyerId: order.buyer_id,
        refundType: "full",
        amount: aggregateRefundedAmount,
        stripeRefundId: input.refundId,
        reason: "stripe_refund_completed",
        correlationId: input.stripeEventId,
      });
    }
  } else if (aggregateStatus === "failed" && aggregateRefundedAmount <= 0) {
    // A failed-only refund can release the seller hold, but releaseHoldForClaim
    // still checks other open claims and all other refund IDs before unblocking.
    await CommerceEngine.releaseHoldForClaim({
      orderId: order.id,
      correlationId: input.stripeEventId,
    });
  } else {
    await holdSellerSaleForRefund(order.order_number, order.seller_id);
    await CommerceEngine.holdForClaim({
      orderId: order.id,
      reason:
        aggregateRefundedAmount > 0
          ? "partial_refund_requires_seller_allocation_review"
          : "stripe_refund_not_completed",
      claimType: aggregateRefundedAmount > 0 ? "partial_refund" : "refund_pending",
      correlationId: input.stripeEventId,
    });
  }

  const lifecycleStripeStatus =
    aggregateStatus === "completed" ? "succeeded" : aggregateStatus === "failed" ? "failed" : "pending";

  await applyOrderRefundLifecycle({
    orderId: order.id,
    refundId: input.refundId,
    amount: aggregateRefundedAmount,
    stripeStatus: lifecycleStripeStatus,
    failureReason: input.failureReason,
    notify: true,
  });
}

export async function syncOrderRefundFromStripeLegacy(input: {
  paymentIntentId: string;
  refundId: string;
  amount: number;
  stripeStatus: string;
  failureReason?: string | null;
}): Promise<void> {
  const admin = createAdminClient();
  const { data: order } = await admin
    .from("orders")
    .select("id, order_number, buyer_id, seller_id, total, stripe_refund_id, refund_status")
    .eq("stripe_payment_intent_id", input.paymentIntentId)
    .maybeSingle();

  if (!order) return;

  const nextStatus = mapStripeRefundStatus(input.stripeStatus);
  const isFullRefund = Number(input.amount) >= Number(order.total) - 0.01;

  // Seller funds are reversed only after Stripe confirms a full buyer refund.
  // Partial refunds are held for an explicit allocation/reconciliation decision;
  // never debit the seller's entire sale for a partial buyer refund.
  if (nextStatus === "completed" && isFullRefund) {
    await CommerceEngine.refundSeller({
      orderId: order.id,
      sellerId: order.seller_id,
      buyerId: order.buyer_id,
      refundType: "full",
      amount: Number(input.amount),
      stripeRefundId: input.refundId,
      reason: "stripe_refund_completed",
    });
  } else if (nextStatus !== "completed") {
    await holdSellerSaleForRefund(order.order_number, order.seller_id);
    await CommerceEngine.holdForClaim({
      orderId: order.id,
      reason: "stripe_refund_not_completed",
      claimType: "refund_pending",
      correlationId: input.refundId,
    });
  } else if (nextStatus === "completed" && !isFullRefund) {
    await holdSellerSaleForRefund(order.order_number, order.seller_id);
    await CommerceEngine.holdForClaim({
      orderId: order.id,
      reason: "partial_refund_requires_seller_allocation_review",
      claimType: "partial_refund",
      correlationId: input.refundId,
    });
  }

  await applyOrderRefundLifecycle({
    orderId: order.id,
    refundId: input.refundId,
    amount: input.amount,
    stripeStatus: input.stripeStatus,
    failureReason: input.failureReason,
    notify: true,
  });
}
