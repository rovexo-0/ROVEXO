import { createAdminClient } from "@/lib/supabase/admin";
import { logPaymentError } from "@/lib/ops/logger";
import { notifyPayoutTransferred } from "@/lib/orders/notifications";
import { getConnectAccountStatus } from "@/lib/stripe/connect";
import { getStripeClient, isStripeConfigured } from "@/lib/stripe/server";

function parseOrderIdFromDescription(description: string | null): string | null {
  if (!description?.startsWith("order:")) return null;
  const orderId = description.slice("order:".length).split("|")[0]?.trim();
  return orderId || null;
}

export type TransferSalePayoutResult =
  | { success: true; transferId: string }
  | { success: false; error: string; retryable: boolean };

export async function transferSalePayoutToConnect(input: {
  saleTransactionId: string;
  userId: string;
  orderId: string;
  orderNumber: string;
  amount: number;
  connectAccountId: string;
  force?: boolean;
  releaseReason: "delivered_plus_24h" | "buyer_confirmed";
}): Promise<TransferSalePayoutResult> {
  const admin = createAdminClient();
  const { data: saleTx, error: saleReadError } = await admin
    .from("wallet_transactions")
    .select("id, wallet_id, user_id, amount, status, stripe_transfer_id, type")
    .eq("id", input.saleTransactionId)
    .maybeSingle();

  if (saleReadError || !saleTx) {
    return { success: false, error: "Sale ledger entry not found.", retryable: true };
  }
  if (saleTx.user_id !== input.userId || saleTx.type !== "sale") {
    return { success: false, error: "Sale ledger ownership validation failed.", retryable: false };
  }
  if (saleTx.status === "completed" && saleTx.stripe_transfer_id) {
    return { success: true, transferId: saleTx.stripe_transfer_id };
  }
  if (saleTx.status !== "pending" || saleTx.stripe_transfer_id) {
    return { success: false, error: "Sale is not eligible for payout.", retryable: false };
  }

  const amountCents = Math.round(Number(saleTx.amount) * 100);
  if (!Number.isFinite(amountCents) || amountCents <= 0 ||
      Math.round(input.amount * 100) !== amountCents) {
    return { success: false, error: "Invalid payout amount.", retryable: false };
  }
  if (!input.connectAccountId) {
    return { success: false, error: "Stripe Connect account is missing.", retryable: false };
  }

  const { data: claimToken, error: claimError } = await admin.rpc("claim_seller_payout", {
    p_sale_transaction_id: input.saleTransactionId,
    p_force: input.force ?? false,
  });
  if (claimError) {
    logPaymentError("Unable to claim seller payout", claimError, { saleTransactionId: input.saleTransactionId });
    return { success: false, error: "Unable to claim payout for processing.", retryable: true };
  }
  if (!claimToken) {
    const { data: current } = await admin
      .from("wallet_transactions")
      .select("status, stripe_transfer_id")
      .eq("id", input.saleTransactionId)
      .maybeSingle();
    if (current?.status === "completed" && current.stripe_transfer_id) {
      return { success: true, transferId: current.stripe_transfer_id };
    }
    return { success: false, error: "Payout is already being processed or is not yet eligible.", retryable: true };
  }

  const { data: claimedSale, error: claimedSaleError } = await admin
    .from("wallet_transactions")
    .select("payout_hold, payout_claim_token")
    .eq("id", input.saleTransactionId)
    .maybeSingle();

  if (claimedSaleError || !claimedSale || claimedSale.payout_claim_token !== claimToken || claimedSale.payout_hold) {
    await admin.rpc("release_seller_payout_claim", {
      p_sale_transaction_id: input.saleTransactionId,
      p_claim_token: claimToken,
    });
    return {
      success: false,
      error: claimedSale?.payout_hold
        ? "Payout is blocked by an active refund or dispute hold."
        : "Unable to verify the active payout claim.",
      retryable: !claimedSale?.payout_hold,
    };
  }

  let transferId: string;
  try {
    if (isStripeConfigured()) {
      const stripe = getStripeClient();
      const transfer = await stripe.transfers.create(
        {
          amount: amountCents,
          currency: "gbp",
          destination: input.connectAccountId,
          metadata: {
            userId: input.userId,
            orderId: input.orderId,
            orderNumber: input.orderNumber,
            saleTransactionId: input.saleTransactionId,
          },
        },
        // One idempotency key per ledger entry: retries after a DB failure recover
        // the original Stripe transfer rather than paying the seller twice.
        { idempotencyKey: `rovexo-sale-payout-${input.saleTransactionId}` },
      );
      transferId = transfer.id;
    } else if (process.env.NODE_ENV === "production") {
      throw new Error("Stripe is not configured.");
    } else {
      transferId = `dev_transfer_${input.saleTransactionId}`;
    }

    const { data: completed, error: completionError } = await admin.rpc("complete_seller_payout", {
      p_sale_transaction_id: input.saleTransactionId,
      p_claim_token: claimToken,
      p_stripe_transfer_id: transferId,
      p_order_id: input.orderId,
      p_release_reason: input.releaseReason,
    });

    if (completionError || completed !== true) {
      throw completionError ?? new Error("Payout claim was lost before ledger completion.");
    }
  } catch (error) {
    try {
      await admin.rpc("release_seller_payout_claim", {
        p_sale_transaction_id: input.saleTransactionId,
        p_claim_token: claimToken,
      });
    } catch (releaseError) {
      logPaymentError("Unable to release seller payout claim", releaseError, {
        saleTransactionId: input.saleTransactionId,
      });
    }
    logPaymentError("Stripe sale payout transfer failed", error, {
      orderId: input.orderId,
      userId: input.userId,
      saleTransactionId: input.saleTransactionId,
    });
    return {
      success: false,
      error: error instanceof Error ? error.message : "Transfer failed.",
      retryable: true,
    };
  }

  const { data: profile } = await admin
    .from("profiles")
    .select("email")
    .eq("id", input.userId)
    .maybeSingle();

  try {
    await notifyPayoutTransferred({
      sellerId: input.userId,
      sellerEmail: profile?.email ?? "",
      amount: Number(saleTx.amount),
      orderNumber: input.orderNumber,
    });
  } catch (notificationError) {
    // A notification failure must not make a committed payout look unsuccessful.
    logPaymentError("Seller payout notification failed after transfer completion", notificationError, {
      saleTransactionId: input.saleTransactionId,
      transferId,
    });
  }

  return { success: true, transferId };
}

/**
 * After the hold period, transfer eligible sale ledger entries to the seller's Connect account.
 * The database claim serializes overlapping cron runs; each ledger row has a stable Stripe key.
 */
export async function processAutomaticSellerPayouts(): Promise<number> {
  const admin = createAdminClient();
  const now = new Date().toISOString();

  const { data: eligibleSales, error } = await admin
    .from("wallet_transactions")
    .select("id, user_id, order_number, amount, description, payout_available_at")
    .eq("type", "sale")
    .eq("status", "pending")
    .eq("payout_hold", false)
    .is("stripe_transfer_id", null)
    .lte("payout_available_at", now)
    .order("payout_available_at", { ascending: true })
    .limit(100);

  if (error) {
    logPaymentError("Unable to load eligible seller payouts", error);
    return 0;
  }
  if (!eligibleSales?.length) return 0;

  let transferred = 0;
  for (const sale of eligibleSales) {
    const orderId = parseOrderIdFromDescription(sale.description);
    if (!orderId) {
      logPaymentError("Sale payout missing order id in description", null, {
        saleTransactionId: sale.id,
      });
      continue;
    }

    const { data: sellerProfile } = await admin
      .from("seller_profiles")
      .select("stripe_connect_account_id")
      .eq("id", sale.user_id)
      .maybeSingle();

    const connectAccountId = sellerProfile?.stripe_connect_account_id;
    if (!connectAccountId) continue;

    let connectStatus: { connected: boolean; payoutsEnabled: boolean };
    try {
      connectStatus = await getConnectAccountStatus(sale.user_id);
    } catch (error) {
      logPaymentError("Unable to verify seller Connect status", error, { sellerId: sale.user_id });
      continue;
    }
    if (!connectStatus.connected || !connectStatus.payoutsEnabled) continue;

    const result = await transferSalePayoutToConnect({
      saleTransactionId: sale.id,
      userId: sale.user_id,
      orderId,
      orderNumber: sale.order_number ?? orderId,
      amount: Number(sale.amount),
      connectAccountId,
      releaseReason: "delivered_plus_24h",
    });
    if (result.success) transferred += 1;
  }

  return transferred;
}
