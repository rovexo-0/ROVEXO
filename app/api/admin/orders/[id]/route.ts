import { NextResponse } from "next/server";
import { requireApiAdmin } from "@/lib/auth/session";
import { z } from "zod";
import { adminUpdateOrderStatus } from "@/lib/admin/queries";

type RouteContext = { params: Promise<{ id: string }> };

const orderStatusSchema = z.enum([
  "awaiting_payment",
  "awaiting_shipment",
  "shipped",
  "delivered",
  "issue_open",
  "completed",
  "cancelled",
]);

export async function PATCH(request: Request, context: RouteContext) {
  const auth = await requireApiAdmin();
  if (auth instanceof NextResponse) {
    return auth;
  }

  const { id } = await context.params;

  try {
    const body: unknown = await request.json();
    const parsed = z.object({ status: orderStatusSchema }).strict().safeParse(body);
    if (!parsed.success) {
      return NextResponse.json({ error: "A valid order status is required." }, { status: 400 });
    }

    const ok = await adminUpdateOrderStatus(id, parsed.data.status, auth.user.id);
    if (!ok) {
      return NextResponse.json({ error: "Invalid order status transition or order not found." }, { status: 409 });
    }

    return NextResponse.json({ success: true });
  } catch {
    return NextResponse.json({ error: "Unable to update order." }, { status: 500 });
  }
}
