import { createAdminClient } from "@/lib/supabase/admin";

type RpcResult = { data: unknown; error: { message: string } | null };
type WebhookRpcClient = {
  rpc(name: string, args: Record<string, unknown>): Promise<RpcResult>;
};

function webhookRpcClient(): WebhookRpcClient {
  return createAdminClient() as unknown as WebhookRpcClient;
}

/**
 * Atomically claims a Stripe event. A processed event or an event currently
 * being handled is ignored; failed or abandoned (5+ minute) claims can retry.
 */
export async function claimStripeWebhookEvent(eventId: string, eventType: string): Promise<boolean> {
  const { data, error } = await webhookRpcClient().rpc("claim_stripe_webhook_event", {
    p_event_id: eventId,
    p_event_type: eventType,
  });

  if (error) {
    throw new Error(`Unable to claim Stripe webhook event: ${error.message}`);
  }

  return data === true;
}

export async function completeStripeWebhookEvent(eventId: string): Promise<void> {
  const { error } = await webhookRpcClient().rpc("complete_stripe_webhook_event", {
    p_event_id: eventId,
  });

  if (error) {
    throw new Error(`Unable to complete Stripe webhook event: ${error.message}`);
  }
}

export async function failStripeWebhookEvent(eventId: string, errorMessage: string): Promise<void> {
  const { error } = await webhookRpcClient().rpc("fail_stripe_webhook_event", {
    p_event_id: eventId,
    p_error: errorMessage.slice(0, 1000),
  });

  if (error) {
    throw new Error(`Unable to mark Stripe webhook event failed: ${error.message}`);
  }
}
