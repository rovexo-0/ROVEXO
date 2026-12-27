import { createAdminClient } from "@/lib/supabase/admin";
import { processAutomaticSellerPayouts } from "@/lib/stripe/payouts";
import { calculatePlatformFee } from "@/lib/orders/pricing";
import { getStripeClient, isStripeConfigured } from "@/lib/stripe/server";

import { DELIVERED_RELEASE_HOURS } from "@/lib/commerce-engine/escrow-constants";

/** @deprecated Use DELIVERED_RELEASE_HOURS from commerce-engine/escrow-constants (24h). */
export const PENDING_HOLD_HOURS = DELIVERED_RELEASE_HOURS;

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * The buyer pays the platform fee separately. Sellers receive the full item
 * price; the 5.5% platform fee is not deducted from seller proceeds.
 */
export function calculateSellerNetAmount(itemPrice: number): {
  platformFee: number;
  sellerAmount: number;
} {
  const platformFee = calculatePlatformFee(itemPrice);
  return {
    platformFee,
    sellerAmount: roundMoney(itemPrice),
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

export async function holdSellerSaleForRefund(
  orderNumber: string,
  sellerId: string,
): Promise<void> {
  const admin = createAdminClient();
  const { data: held, error } = await admin.rpc("hold_seller_sale_for_refund", {
    p_seller_id: sellerId,
    p_order_number: orderNumber,
  });

  if (error) {
    throw new Error(`Unable to hold seller payout for refund: ${error.message}`);
  }
  // No seller sale ledger means there are no pending seller funds to hold.
  if (held === false) return;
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

  // Block new payouts before inspecting/reversing any existing transfer. The
  // atomic RPC also persists the hold when a payout claim is already in flight.
  await holdSellerSaleForRefund(order.order_number, sellerId);

  const { data: saleTx, error: saleError } = await admin
    .from("wallet_transactions")
    .select("id, amount, status, stripe_transfer_id, payout_transfer_id, payout_attempt_key, payout_claim_token, stripe_transfer_reversed_amount")
    .eq("user_id", sellerId)
    .eq("order_number", order.order_number)
    .eq("type", "sale")
    .maybeSingle();

  if (saleError) throw new Error(`Unable to load seller sale ledger for refund: ${saleError.message}`);
  // Legacy/direct-contact orders may not have a marketplace seller ledger.
  if (!saleTx) return;

  // Refund the exact seller proceeds recorded in the ledger. This also
  // reconciles legacy sales created before the buyer-paid platform-fee model.
  const sellerAmount = roundMoney(Number(saleTx.amount));
  if (!Number.isFinite(sellerAmount) || sellerAmount <= 0) {
    throw new Error("Seller sale ledger contains an invalid refund amount.");
  }
  let stripeAmountReversed: number | null = null;

  let externalTransferId = saleTx.stripe_transfer_id ?? saleTx.payout_transfer_id;

  // If Stripe created the transfer but the application crashed before the
  // transfer ID reached the wallet row, recover it with the same persistent
  // Stripe idempotency key. Reversing this recovered ID prevents a refund and
  // an untracked Connect transfer from coexisting.
  if (!externalTransferId && saleTx.status === "pending" && saleTx.payout_attempt_key) {
    if (isStripeConfigured()) {
      const { data: sellerProfile, error: sellerProfileError } = await admin
        .from("seller_profiles")
        .select("stripe_connect_account_id")
        .eq("id", sellerId)
        .maybeSingle();

      if (sellerProfileError || !sellerProfile?.stripe_connect_account_id) {
        throw new Error("Unable to recover the in-flight Stripe payout destination for refund.");
      }

      const stripe = getStripeClient();
      const recoveredTransfer = await stripe.transfers.create(
        {
          amount: Math.round(sellerAmount * 100),
          currency: "gbp",
          destination: sellerProfile.stripe_connect_account_id,
          metadata: {
            userId: sellerId,
            orderId,
            orderNumber: order.order_number,
            saleTransactionId: saleTx.id,
          },
        },
        { idempotencyKey: saleTx.payout_attempt_key },
      );
      externalTransferId = recoveredTransfer.id;
    } else if (process.env.NODE_ENV !== "production") {
      externalTransferId = `dev_transfer_${saleTx.id}`;
    } else {
      throw new Error("Stripe is not configured; cannot recover an in-flight seller payout.");
    }

    const { data: attemptRecorded, error: attemptRecordError } = await admin.rpc(
      "record_seller_payout_transfer_attempt",
      {
        p_sale_transaction_id: saleTx.id,
        p_attempt_key: saleTx.payout_attempt_key,
        p_transfer_id: externalTransferId,
      },
    );

    if (attemptRecordError || attemptRecorded !== true) {
      const { data: refreshedSale, error: refreshError } = await admin
        .from("wallet_transactions")
        .select("stripe_transfer_id, payout_transfer_id, status")
        .eq("id", saleTx.id)
        .maybeSingle();

      const persistedTransferId = refreshedSale?.stripe_transfer_id ?? refreshedSale?.payout_transfer_id;
      if (refreshError || !persistedTransferId) {
        throw new Error("Unable to persist recovered Stripe payout ID; seller refund remains blocked.");
      }
      externalTransferId = persistedTransferId;
    }
  }

  if (externalTransferId && saleTx.status !== "refunded") {
    // Once the refund hold is set and the external transfer ID is durable,
    // release any abandoned/active payout claim. The completion RPC also checks
    // payout_hold, so the old worker cannot commit a payout after this point.
    const { data: claimState, error: claimReadError } = await admin
      .from("wallet_transactions")
      .select("payout_claim_token")
      .eq("id", saleTx.id)
      .maybeSingle();

    if (claimReadError) {
      throw new Error("Unable to verify seller payout claim before refund.");
    }
    if (claimState?.payout_claim_token) {
      const { error: releaseClaimError } = await admin.rpc("release_seller_payout_claim", {
        p_sale_transaction_id: saleTx.id,
        p_claim_token: claimState.payout_claim_token,
      });
      if (releaseClaimError) {
        throw new Error("Unable to release in-flight seller payout claim for refund.");
      }
    }

    const isSyntheticTransfer = externalTransferId.startsWith("dev_transfer_");
    if (isSyntheticTransfer && process.env.NODE_ENV === "production") {
      throw new Error("Synthetic seller transfer IDs are not permitted in production.");
    }

    if (isSyntheticTransfer) {
      stripeAmountReversed = Number(saleTx.amount);
    } else if (isStripeConfigured()) {
      const stripe = getStripeClient();
      const transferAmountCents = Math.round(Number(saleTx.amount) * 100);
      const beforeReversal = await stripe.transfers.retrieve(externalTransferId);
      const alreadyReversedCents = Math.round(Number(beforeReversal.amount_reversed ?? 0));

      if (alreadyReversedCents < transferAmountCents) {
        const remainingCents = transferAmountCents - alreadyReversedCents;
        await stripe.transfers.createReversal(
          externalTransferId,
          {
            amount: remainingCents,
            metadata: {
              orderId,
              sellerId,
              saleTransactionId: saleTx.id,
              reason: "seller_refund",
            },
          },
          {
            // The key is stable for retries of this exact remaining amount. If
            // a manual/earlier partial reversal exists, the next amount gets a
            // distinct key rather than reusing one with different parameters.
            idempotencyKey: `rovexo-sale-refund-reversal-${saleTx.id}-${transferAmountCents}-${alreadyReversedCents}`,
          },
        );
      }

      const transfer = await stripe.transfers.retrieve(externalTransferId);
      stripeAmountReversed = Math.round(Number(transfer.amount_reversed ?? 0)) / 100;
      if (stripeAmountReversed < Number(saleTx.amount)) {
        throw new Error("Stripe seller transfer is not fully reversed yet; wallet refund remains blocked.");
      }
    } else if (process.env.NODE_ENV === "production") {
      throw new Error("Stripe is not configured; cannot reverse the seller's completed Connect transfer.");
    } else {
      throw new Error("Cannot verify the seller's Stripe transfer reversal.");
    }
  }

  const { data: refunded, error } = await admin.rpc("refund_seller_sale_atomic", {
    p_order_id: orderId,
    p_seller_id: sellerId,
    p_order_number: order.order_number,
    p_product_title: `Refund — ${order.order_number}`,
    p_amount: sellerAmount,
    p_stripe_amount_reversed: stripeAmountReversed,
  });

  if (error) {
    throw new Error(`Unable to atomically refund seller wallet: ${error.message}`);
  }
  if (refunded !== true) {
    throw new Error("Seller sale ledger entry was not found for refund.");
  }
}
