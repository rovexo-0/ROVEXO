import { createAdminClient } from "@/lib/supabase/admin";

type RpcResult = { data: unknown; error: { message: string } | null };
type WebhookRpcClient = {
  rpc(name: string, args: Record<string, unknown>): Promise<RpcResult>;
};

function webhookRpcClient(): WebhookRpcClient {
  return createAdminClient() as unknown as WebhookRpcClient;
}

/**
 * Atomically claims a Stripe event and returns a fencing token. A processed
 * event or active claim is ignored; failed or abandoned claims can retry.
 */
export async function claimStripeWebhookEvent(
  eventId: string,
  eventType: string,
): Promise<string | null> {
  const { data, error } = await webhookRpcClient().rpc("claim_stripe_webhook_event", {
    p_event_id: eventId,
    p_event_type: eventType,
  });

  if (error) {
    throw new Error(`Unable to claim Stripe webhook event: ${error.message}`);
  }

  return typeof data === "string" ? data : null;
}

export async function renewStripeWebhookEvent(
  eventId: string,
  claimToken: string,
): Promise<boolean> {
  const { data, error } = await webhookRpcClient().rpc("renew_stripe_webhook_event", {
    p_event_id: eventId,
    p_claim_token: claimToken,
  });

  if (error) {
    throw new Error(`Unable to renew Stripe webhook lease: ${error.message}`);
  }
  return data === true;
}

export async function completeStripeWebhookEvent(
  eventId: string,
  claimToken: string,
): Promise<void> {
  const { data, error } = await webhookRpcClient().rpc("complete_stripe_webhook_event", {
    p_event_id: eventId,
    p_claim_token: claimToken,
  });

  if (error) {
    throw new Error(`Unable to complete Stripe webhook event: ${error.message}`);
  }
  if (data !== true) {
    throw new Error("Stripe webhook claim expired before completion.");
  }
}

export async function failStripeWebhookEvent(
  eventId: string,
  claimToken: string,
  errorMessage: string,
): Promise<void> {
  const { data, error } = await webhookRpcClient().rpc("fail_stripe_webhook_event", {
    p_event_id: eventId,
    p_claim_token: claimToken,
    p_error: errorMessage.slice(0, 1000),
  });

  if (error) {
    throw new Error(`Unable to mark Stripe webhook event failed: ${error.message}`);
  }
  if (data !== true) {
    throw new Error("Stripe webhook claim expired before failure state could be recorded.");
  }
}
