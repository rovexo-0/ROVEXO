import { afterEach, describe, expect, it, vi } from "vitest";
import { hasIsolatedE2EDatabase, hasSafeE2ETarget } from "@/e2e/helpers/safe-database";

const VALID_STAGING_ENV = {
  NEXT_PUBLIC_SUPABASE_URL: "https://rovexo-staging.supabase.co",
  ROVEXO_E2E_DATABASE_PROJECT_REF: "rovexo-staging",
  ROVEXO_PRODUCTION_SUPABASE_PROJECT_REF: "rovexo-production",
  SUPABASE_SERVICE_ROLE_KEY: "test-service-role-key",
};

describe("destructive E2E environment guard", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("allows only a named staging Supabase project with a service role key", () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", VALID_STAGING_ENV.NEXT_PUBLIC_SUPABASE_URL);
    vi.stubEnv("ROVEXO_E2E_DATABASE_PROJECT_REF", VALID_STAGING_ENV.ROVEXO_E2E_DATABASE_PROJECT_REF);
    vi.stubEnv("ROVEXO_PRODUCTION_SUPABASE_PROJECT_REF", VALID_STAGING_ENV.ROVEXO_PRODUCTION_SUPABASE_PROJECT_REF);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", VALID_STAGING_ENV.SUPABASE_SERVICE_ROLE_KEY);

    expect(hasIsolatedE2EDatabase()).toBe(true);
    expect(hasSafeE2ETarget()).toBe(true);
  });

  it("blocks the production Supabase project even when staging markers are configured", () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://rovexo-production.supabase.co");
    vi.stubEnv("ROVEXO_E2E_DATABASE_PROJECT_REF", "rovexo-staging");
    vi.stubEnv("ROVEXO_PRODUCTION_SUPABASE_PROJECT_REF", "rovexo-production");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");

    expect(hasIsolatedE2EDatabase()).toBe(false);
    expect(hasSafeE2ETarget()).toBe(false);
  });

  it("blocks when staging and production project identifiers are identical", () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://rovexo-staging.supabase.co");
    vi.stubEnv("ROVEXO_E2E_DATABASE_PROJECT_REF", "rovexo-staging");
    vi.stubEnv("ROVEXO_PRODUCTION_SUPABASE_PROJECT_REF", "rovexo-staging");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");

    expect(hasIsolatedE2EDatabase()).toBe(false);
  });

  it("blocks missing service credentials and non-Supabase remote hosts", () => {
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://database.example.com");
    vi.stubEnv("ROVEXO_E2E_DATABASE_PROJECT_REF", "rovexo-staging");
    vi.stubEnv("ROVEXO_PRODUCTION_SUPABASE_PROJECT_REF", "rovexo-production");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");

    expect(hasIsolatedE2EDatabase()).toBe(false);
  });
});
