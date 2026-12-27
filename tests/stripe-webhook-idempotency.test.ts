import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  resolve(process.cwd(), "supabase/migrations/20261226000000_stripe_webhook_event_idempotency.sql"),
  "utf8",
);
const helper = readFileSync(resolve(process.cwd(), "lib/stripe/webhook-idempotency.ts"), "utf8");
const handler = readFileSync(resolve(process.cwd(), "lib/stripe/webhook-handler.ts"), "utf8");

describe("Stripe webhook idempotency fencing", () => {
  it("issues a unique claim token and only reclaims failed or stale processing events", () => {
    expect(migration).toContain("claim_token uuid");
    expect(migration).toContain("v_claim_token uuid := gen_random_uuid()");
    expect(migration).toContain("locked_at < now() - interval '5 minutes'");
    expect(migration).toContain("claim_token = excluded.claim_token");
  });

  it("requires the current claim token to complete or fail an event", () => {
    expect(migration).toContain("and claim_token = p_claim_token");
    expect(helper).toContain("p_claim_token: claimToken");
    expect(handler).toContain("const claimToken = await claimStripeWebhookEvent");
    expect(handler).toContain("completeStripeWebhookEvent(event.id, claimToken)");
    expect(handler).toContain("failStripeWebhookEvent(\n        event.id,\n        claimToken,");
    expect(migration).toContain("function public.renew_stripe_webhook_event");
    expect(helper).toContain('rpc("renew_stripe_webhook_event"');
    expect(handler).toContain("renewStripeWebhookEvent(event.id, claimToken)");
    expect(handler).toContain("setInterval");
    expect(handler).toContain("clearInterval(renewalTimer)");
  });
});
