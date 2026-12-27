import { createAdminClient } from "@/lib/supabase/admin";
import { syncOrderRefundFromStripe } from "@/lib/orders/refund-lifecycle.server";

export async function reverseFailedStripeTransfer(
  transferId: string,
  amountReversedCents: number,
): Promise<boolean> {
  if (!Number.isFinite(amountReversedCents) || amountReversedCents <= 0) {
    return false;
  }

  const admin = createAdminClient();
  const { data, error } = await admin.rpc("restore_reversed_seller_transfer_atomic", {
    p_stripe_transfer_id: transferId,
    p_amount_reversed: Math.round(amountReversedCents) / 100,
  });

  if (error) {
    throw new Error(`Unable to reconcile reversed Stripe transfer: ${error.message}`);
  }
  return data === true;
}

export async function syncStripeRefundFromCharge(input: {
  paymentIntentId: string;
  refundId: string;
  amount?: number;
  stripeStatus?: string | null;
  failureReason?: string | null;
  stripeEventId: string;
  stripeEventCreatedAt: string;
  cumulativeRefundedAmount?: number | null;
}): Promise<void> {
  await syncOrderRefundFromStripe({
    paymentIntentId: input.paymentIntentId,
    refundId: input.refundId,
    amount: input.amount ?? 0,
    stripeStatus: input.stripeStatus,
    failureReason: input.failureReason,
    stripeEventId: input.stripeEventId,
    stripeEventCreatedAt: input.stripeEventCreatedAt,
    cumulativeRefundedAmount: input.cumulativeRefundedAmount ?? null,
  });
}
