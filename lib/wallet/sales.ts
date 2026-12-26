import { createAdminClient } from "@/lib/supabase/admin";
import { processAutomaticSellerPayouts } from "@/lib/stripe/payouts";
import { calculatePlatformFee } from "@/lib/orders/pricing";

import { DELIVERED_RELEASE_HOURS } from "@/lib/commerce-engine/escrow-constants";

/** @deprecated Use DELIVERED_RELEASE_HOURS from commerce-engine/escrow-constants (24h). */
export const PENDING_HOLD_HOURS = DELIVERED_RELEASE_HOURS;

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export function calculateSellerNetAmount(itemPrice: number): {
  platformFee: number;
  sellerAmount: number;
} {
  const platformFee = calculatePlatformFee(itemPrice);
  return {
    platformFee,
    sellerAmount: roundMoney(itemPrice - platformFee),
  };
}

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
  const { data: order, error: orderError } = await admin
    .from("orders")
    .select("order_number, item_price")
    .eq("id", orderId)
    .maybeSingle();

  if (orderError) throw new Error(`Unable to load order for seller refund: ${orderError.message}`);
  if (!order) return;

  const { sellerAmount } = calculateSellerNetAmount(Number(order.item_price));
  const { data: refunded, error } = await admin.rpc("refund_seller_sale_atomic", {
    p_order_id: orderId,
    p_seller_id: sellerId,
    p_order_number: order.order_number,
    p_product_title: `Refund — ${order.order_number}`,
    p_amount: sellerAmount,
  });

  if (error) {
    throw new Error(`Unable to atomically refund seller wallet: ${error.message}`);
  }
  if (refunded !== true) {
    throw new Error("Seller sale ledger entry was not found for refund.");
  }
}
