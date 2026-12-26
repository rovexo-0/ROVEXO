import { createAdminClient } from "@/lib/supabase/admin";
import { logPaymentError } from "@/lib/ops/logger";
import { notifyPayoutTransferred } from "@/lib/orders/notifications";
import { getStripeClient, isStripeConfigured } from "@/lib/stripe/server";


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
    .select("payout_hold, payout_claim_token, payout_transfer_id, payout_attempt_key")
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

  const payoutAttemptKey = claimedSale.payout_attempt_key;
  if (!payoutAttemptKey) {
    await admin.rpc("release_seller_payout_claim", {
      p_sale_transaction_id: input.saleTransactionId,
      p_claim_token: claimToken,
    });
    return {
      success: false,
      error: "Payout attempt is missing its durable Stripe idempotency key.",
      retryable: true,
    };
  }

  let transferId: string;
  try {
    // Reuse an already-created external transfer after a prior database
    // completion failure. The attempt ID is durable before wallet settlement.
    if (claimedSale.payout_transfer_id) {
      transferId = claimedSale.payout_transfer_id;
    } else if (isStripeConfigured()) {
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
        // This key is stored on the sale row at claim time, so a process retry
        // after Stripe success but before the database write returns the same
        // transfer instead of creating a second payout.
        { idempotencyKey: claimedSale.payout_attempt_key },
      );
      transferId = transfer.id;
    } else if (process.env.NODE_ENV === "production") {
      throw new Error("Stripe is not configured.");
    } else {
      transferId = `dev_transfer_${input.saleTransactionId}`;
    }

    const { data: attemptRecorded, error: attemptError } = await admin.rpc(
      "record_seller_payout_transfer_attempt",
      {
        p_sale_transaction_id: input.saleTransactionId,
        p_attempt_key: claimedSale.payout_attempt_key,
        p_transfer_id: transferId,
      },
    );

    if (attemptError || attemptRecorded !== true) {
      throw attemptError ?? new Error("Unable to persist the Stripe transfer attempt before wallet settlement.");
    }

    if (isStripeConfigured() && !transferId.startsWith("dev_transfer_")) {
      const stripe = getStripeClient();
      const transfer = await stripe.transfers.retrieve(transferId);
      const transferDestination =
        typeof transfer.destination === "string"
          ? transfer.destination
          : transfer.destination?.id ?? null;

      if (
        transfer.amount !== amountCents ||
        transfer.currency.toLowerCase() !== "gbp" ||
        transferDestination !== input.connectAccountId ||
        transfer.metadata?.saleTransactionId !== input.saleTransactionId
      ) {
        throw new Error("Stripe payout transfer does not match the claimed seller sale.");
      }

      const reversedCents = Math.round(Number(transfer.amount_reversed ?? 0));
      if (reversedCents > 0) {
        const { error: reverseReconciliationError } = await admin.rpc(
          "restore_reversed_seller_transfer_atomic",
          {
            p_stripe_transfer_id: transferId,
            p_amount_reversed: reversedCents / 100,
          },
        );
        if (reverseReconciliationError) {
          throw new Error("Unable to reconcile an already-reversed Stripe payout attempt.");
        }
        throw new Error("Stripe payout attempt was already reversed; manual reconciliation is required.");
      }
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
/**
 * Backwards-compatible entry point for the previous payout worker.
 * All automatic releases now pass through the Commerce Engine's single
 * eligibility gate, which checks delivery, refunds and protection cases before
 * invoking the same atomic Stripe Connect transfer path.
 */
export async function processAutomaticSellerPayouts(): Promise<number> {
  const { releaseEligibleOrders } = await import("@/lib/commerce-engine/settlement");
  return releaseEligibleOrders();
}
