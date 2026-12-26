import { createAdminClient } from "@/lib/supabase/admin";
import { processAutomaticSellerPayouts } from "@/lib/stripe/payouts";
import { calculatePlatformFee } from "@/lib/orders/pricing";

import { DELIVERED_RELEASE_HOURS } from "@/lib/commerce-engine/escrow-constants";

/** @deprecated Use DELIVERED_RELEASE_HOURS from commerce-engine/escrow-constants (24h). */
export const PENDING_HOLD_HOURS = DELIVERED_RELEASE_HOURS;

/**
 * Credits the seller's pending wallet balance and inserts its sale ledger row
 * in one database transaction. The RPC serializes duplicate order fulfilment.
 */
export async function creditSellerForOrder(input: {
  orderId: string;
  orderNumber: string;
  sellerId: string;
  productTitle: string;
  productImageUrl: string;
  itemPrice: number;
  stripePaymentIntentId?: string | null;
}): Promise<void> {
  if (!Number.isFinite(input.itemPrice) || input.itemPrice <= 0) {
    throw new Error("Invalid seller sale amount.");
  }

  const { sellerAmount } = calculateSellerNetAmount(input.itemPrice);
  const piSuffix = input.stripePaymentIntentId ? `|pi:${input.stripePaymentIntentId}` : "";
  const admin = createAdminClient();
  const { error } = await admin.rpc("credit_seller_sale_atomic", {
    p_seller_id: input.sellerId,
    p_order_number: input.orderNumber,
    p_product_title: input.productTitle,
    p_product_image_url: input.productImageUrl,
    p_amount: sellerAmount,
    p_payout_available_at: null,
    p_description: `order:${input.orderId}${piSuffix}`,
  });

  if (error) {
    throw new Error(`Unable to atomically credit seller wallet: ${error.message}`);
  }
}

/**
 * Runs automatic Connect transfers for sales past the hold period, then returns the count transferred.
 * Preserves the legacy function name used by cron maintenance.
 */
export async function releaseSellerPendingBalances(): Promise<number> {
  return processAutomaticSellerPayouts();
}

export async function refundSellerForOrder(orderId: string, sellerId: string): Promise<void> {
  const admin = createAdminClient();
  const { data: order } = await admin
    .from("orders")
    .select("order_number, item_price")
    .eq("id", orderId)
    .maybeSingle();

  if (!order) {
    return;
  }

  const { data: saleTx } = await admin
    .from("wallet_transactions")
    .select("*")
    .eq("user_id", sellerId)
    .eq("order_number", order.order_number)
    .eq("type", "sale")
    .maybeSingle();

  const { sellerAmount } = calculateSellerNetAmount(Number(order.item_price));
  const wallet = await ensureWallet(sellerId);
  if (!wallet) {
    return;
  }

  if (saleTx?.status === "pending" && !saleTx.stripe_transfer_id) {
    await admin
      .from("wallets")
      .update({
        pending_balance: Math.max(0, roundMoney(Number(wallet.pending_balance) - sellerAmount)),
      })
      .eq("id", wallet.id);
  } else if (saleTx?.status === "completed" && saleTx.stripe_transfer_id) {
    // Transfer already sent to Connect; ledger refund entry only (Stripe reversal handled separately).
  } else if (saleTx?.status === "completed") {
    await admin
      .from("wallets")
      .update({
        available_balance: Math.max(0, roundMoney(Number(wallet.available_balance) - sellerAmount)),
      })
      .eq("id", wallet.id);
  }

  if (saleTx) {
    await admin
      .from("wallet_transactions")
      .update({ status: "refunded" })
      .eq("id", saleTx.id);
  }

  await admin.from("wallet_transactions").insert({
    wallet_id: wallet.id,
    user_id: sellerId,
    order_number: order.order_number,
    product_title: `Refund — ${order.order_number}`,
    amount: -sellerAmount,
    status: "completed",
    type: "refund",
    description: `order:${orderId}`,
  });
}
