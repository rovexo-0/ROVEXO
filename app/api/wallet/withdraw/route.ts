import { NextResponse } from "next/server";

export async function POST() {
  // Stripe Connect handles seller payouts automatically after the platform
  // creates a transfer. Manual withdrawals remain disabled until a separately
  // verified provider workflow exists; never debit a wallet speculatively.
  return NextResponse.json(
    { error: "Manual withdrawals are unavailable. Complete Stripe Connect onboarding to receive seller payouts." },
    { status: 503 },
  );
}
