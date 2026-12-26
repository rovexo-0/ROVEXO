import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiAuth } from "@/lib/auth/session";

const withdrawSchema = z.object({
  methodId: z.string().uuid(),
  amount: z.number().positive(),
});

export async function POST() {
  // Bank-account details are stored, but no verified bank-transfer provider is
  // wired into this route. Never debit a wallet or mark a transfer completed
  // until an external provider confirms the payout.
  return NextResponse.json(
    { error: "Withdrawals are temporarily unavailable while bank-transfer processing is being completed." },
    { status: 503 },
  );
}
