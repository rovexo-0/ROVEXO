import { NextRequest, NextResponse } from "next/server";
import { applySeoRouting } from "@/lib/seo/engine/middleware-handler";
import { updateSession } from "@/lib/supabase/middleware";
import { PRODUCTION_CSP } from "@/lib/ops/security-headers";

const STAFF_HOSTS = new Set(
  (process.env.STAFF_HOSTS ?? "staff.rovexo.co.uk,staff.localhost")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean),
);

export async function middleware(request: NextRequest) {
  const isProduction = process.env.NODE_ENV === "production";
  const nonce = isProduction ? btoa(crypto.randomUUID()) : null;
  const contentSecurityPolicy = nonce
    ? PRODUCTION_CSP.replaceAll("__ROVEXO_NONCE__", nonce)
    : null;

  // Next.js reads the nonce from the request CSP header and applies it to its
  // framework/bootstrap scripts. The nonce is unique per request and is also
  // exposed to server components through x-nonce for intentional inline scripts.
  let requestForRendering = request;
  if (nonce && contentSecurityPolicy) {
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set("x-nonce", nonce);
    requestHeaders.set("Content-Security-Policy", contentSecurityPolicy);
    requestForRendering = new NextRequest(request, { headers: requestHeaders });
  }

  const withSecurityHeaders = (response: NextResponse) => {
    if (contentSecurityPolicy) {
      response.headers.set("Content-Security-Policy", contentSecurityPolicy);
    }
    return response;
  };

  const seoResponse = await applySeoRouting(requestForRendering);
  if (seoResponse) return withSecurityHeaders(seoResponse);

  const host = requestForRendering.headers.get("host")?.split(":")[0]?.toLowerCase();
  if (host && STAFF_HOSTS.has(host) && requestForRendering.nextUrl.pathname === "/") {
    const url = requestForRendering.nextUrl.clone();
    url.pathname = "/staff";
    return withSecurityHeaders(
      await updateSession(new NextRequest(url, requestForRendering)),
    );
  }

  return withSecurityHeaders(await updateSession(requestForRendering));
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|sw\\.js|manifest\\.webmanifest|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
