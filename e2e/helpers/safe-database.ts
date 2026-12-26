/**
 * Destructive E2E specs require an explicitly identified isolated Supabase project.
 * Merely having service-role credentials is not sufficient: local .env files can
 * otherwise point the test runner at a production database.
 */
export function hasIsolatedE2EDatabase(): boolean {
  const rawUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? "";
  const expectedRef = process.env.ROVEXO_E2E_DATABASE_PROJECT_REF?.trim() ?? "";
  const productionRef = process.env.ROVEXO_PRODUCTION_SUPABASE_PROJECT_REF?.trim() ?? "";
  const serviceKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    process.env.SUPABASE_SECRET_KEY?.trim() ||
    "";

  if (!rawUrl || !expectedRef || !productionRef || !serviceKey || expectedRef === productionRef) {
    return false;
  }

  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    let projectRef: string | null = null;

    if (hostname.endsWith(".supabase.co")) {
      projectRef = hostname.slice(0, -".supabase.co".length);
    } else if (["localhost", "127.0.0.1", "::1"].includes(hostname)) {
      // Local Supabase is accepted only with both explicit project-ref markers
      // above, which still have to differ from the production project.
      projectRef = expectedRef;
    } else {
      return false;
    }

    return projectRef === expectedRef;
  } catch {
    return false;
  }
}

export function assertIsolatedE2EDatabase(): void {
  if (!hasIsolatedE2EDatabase()) {
    throw new Error(
      "Destructive E2E is disabled. Configure ROVEXO_E2E_DATABASE_PROJECT_REF to match the dedicated staging Supabase project and ROVEXO_PRODUCTION_SUPABASE_PROJECT_REF to the distinct production project ref.",
    );
  }
}

export function hasSafeE2ETarget(): boolean {
  if (!hasIsolatedE2EDatabase()) return false;

  const rawBaseUrl = process.env.PLAYWRIGHT_BASE_URL?.trim() || "http://127.0.0.1:13025";
  const allowedHost = process.env.ROVEXO_E2E_ALLOWED_HOST?.trim().toLowerCase() ?? "";
  const productionBaseUrl = process.env.ROVEXO_PRODUCTION_BASE_URL?.trim() ?? "";

  try {
    const target = new URL(rawBaseUrl);
    const hostname = target.hostname.toLowerCase();
    if (["localhost", "127.0.0.1", "::1"].includes(hostname)) return true;

    if (!allowedHost || hostname !== allowedHost || !productionBaseUrl) return false;
    const productionHost = new URL(productionBaseUrl).hostname.toLowerCase();
    return hostname !== productionHost;
  } catch {
    return false;
  }
}
