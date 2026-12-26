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
    const projectRef = hostname.endsWith(".supabase.co")
      ? hostname.slice(0, -".supabase.co".length)
      : process.env.ROVEXO_E2E_DATABASE_PROJECT_REF?.trim();

    return Boolean(projectRef && projectRef === expectedRef);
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
