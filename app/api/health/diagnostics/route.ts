import { NextResponse } from "next/server";
import { requireApiSuperAdmin } from "@/lib/auth/session";
import { enterpriseErrorResponse, enterpriseSuccessResponse } from "@/lib/api/enterprise-response";
import { validateProductionEnvironment, validatePlatformSecuritySurface } from "@/lib/ops/production-env";
import { validateSecurityHeaderConfiguration } from "@/lib/ops/security-headers";

export const dynamic = "force-dynamic";

/** Extended environment and security diagnostics are restricted to super-admins. */
export async function GET(request: Request) {
  const auth = await requireApiSuperAdmin();
  if (auth instanceof NextResponse) return auth;

  const startedAt = Date.now();
  try {
    const environment = validateProductionEnvironment();
    const securitySurface = validatePlatformSecuritySurface();
    const headers = validateSecurityHeaderConfiguration(process.env.NODE_ENV === "production");

    return enterpriseSuccessResponse(
      { environment, securitySurface, headers },
      {
        request,
        startedAt,
        diagnostics: {
          route: "/api/health/diagnostics",
          productionReady: environment.productionReady && headers.pass && securitySurface.pass,
        },
      },
    );
  } catch {
    return enterpriseErrorResponse("Diagnostics failed.", {
      request,
      startedAt,
      status: 500,
      diagnostics: { route: "/api/health/diagnostics" },
    });
  }
}
