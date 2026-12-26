import { NextResponse } from "next/server";
import { z } from "zod";

import { requireApiAuth } from "@/lib/auth/session";
import { enforceRateLimit } from "@/lib/api/rate-limit";
import { generateShippingLabelForOrder } from "@/lib/shipping/label-generation.server";
import { getShippingLabelSignedUrl } from "@/lib/shipping/label-storage.server";
import { createShippingAdminClient } from "@/lib/shipping/db-client";
import { createAdminClient } from "@/lib/supabase/admin";
import { activeProviders } from "@/lib/shipping/pricing/service.server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const bodySchema = z.object({
  orderId: z.string().uuid(),
  parcelId: z.string().uuid().optional(),
});

/**
 * Canonical shipping label API — provider-agnostic.
 * Routes through ShippingEngine (Sendcloud).
 */
export async function GET(request: Request) {
  const auth = await requireApiAuth();
  if (auth instanceof NextResponse) return auth;

  const limited = await enforceRateLimit(request, "shipping-labels", 30, 60_000);
  if (limited) return limited;

  const { searchParams } = new URL(request.url);
  const orderId = searchParams.get("orderId");
  const parcelId = searchParams.get("parcelId");
  if (!orderId || !z.string().uuid().safeParse(orderId).success) {
    return NextResponse.json({ error: "A valid orderId is required." }, { status: 400 });
  }
  if (parcelId && !z.string().uuid().safeParse(parcelId).success) {
    return NextResponse.json({ error: "Invalid parcelId." }, { status: 400 });
  }

  const admin = createShippingAdminClient();

  // The admin client bypasses RLS, so ownership must be checked explicitly
  // before reading or signing any private shipping-label URL.
  const orderAdmin = createAdminClient();
  const { data: order, error: orderError } = await orderAdmin
    .from("orders")
    .select("id, buyer_id, seller_id")
    .eq("id", orderId)
    .maybeSingle();

  if (orderError) {
    return NextResponse.json({ error: "Unable to verify order access." }, { status: 500 });
  }
  if (!order || (order.buyer_id !== auth.user.id && order.seller_id !== auth.user.id)) {
    return NextResponse.json({ error: "Order not found." }, { status: 404 });
  }

  const { data: record, error: recordError } = await admin
    .from("shipping_records")
    .select("id")
    .eq("order_id", orderId)
    .maybeSingle();

  if (recordError) {
    return NextResponse.json({ error: "Unable to load shipping record." }, { status: 500 });
  }

  const recordId = (record as { id?: string } | null)?.id;
  if (!recordId) {
    return NextResponse.json({ error: "Shipping record not found." }, { status: 404 });
  }

  let labelQuery = admin
    .from("shipping_labels_v1")
    .select("pdf_storage_path, label_url, tracking_number, carrier, provider, shipment_parcel_id")
    .eq("shipping_record_id", recordId);

  if (parcelId) {
    labelQuery = labelQuery.eq("shipment_parcel_id", parcelId);
  } else {
    // Multi-parcel shipments can have several labels. The legacy single-label
    // response resolves deterministically to parcel 1 when no parcel is asked for.
    labelQuery = labelQuery.order("parcel_number", { ascending: true }).limit(1);
  }

  const { data: labelRow, error: labelError } = await labelQuery.maybeSingle();
  if (labelError) {
    return NextResponse.json({ error: "Unable to load shipping label." }, { status: 500 });
  }

  const label = labelRow as {
    pdf_storage_path?: string | null;
    label_url?: string | null;
    tracking_number?: string | null;
    carrier?: string | null;
    provider?: string | null;
  } | null;

  if (!label?.pdf_storage_path && !label?.label_url) {
    return NextResponse.json({ error: "Label not found." }, { status: 404 });
  }

  const signedUrl = label.pdf_storage_path
    ? await getShippingLabelSignedUrl(label.pdf_storage_path)
    : label.label_url;

  if (!signedUrl) {
    return NextResponse.json({ error: "Unable to access shipping label." }, { status: 404 });
  }

  return NextResponse.json({
    ok: true,
    pdfUrl: signedUrl,
    trackingNumber: label.tracking_number,
    carrier: label.carrier,
    provider: label.provider ?? "sendcloud",
  });
}

export async function POST(request: Request) {
  const auth = await requireApiAuth();
  if (auth instanceof NextResponse) return auth;

  const limited = await enforceRateLimit(request, "shipping-labels", 10, 60_000);
  if (limited) return limited;

  if (activeProviders().length === 0) {
    return NextResponse.json({ error: "No shipping provider is configured." }, { status: 503 });
  }

  const body = await request.json().catch(() => null);
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid label request." }, { status: 400 });
  }

  const result = await generateShippingLabelForOrder(
    parsed.data.orderId,
    auth.user.id,
    parsed.data.parcelId,
  );
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: 400 });
  }

  return NextResponse.json({
    ok: true,
    label: result.label,
    record: result.record,
    parcel: result.parcel,
  });
}
