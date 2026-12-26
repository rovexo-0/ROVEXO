import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { PRODUCTION_CSP } from "@/lib/ops/security-headers";

describe("production CSP deployment requirements", () => {
  it("uses a per-request script nonce without unsafe script execution directives", () => {
    expect(PRODUCTION_CSP).toContain("'nonce-__ROVEXO_NONCE__'");
    const scriptSrc = PRODUCTION_CSP.split(";").find((directive) => directive.trim().startsWith("script-src")) ?? "";
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toContain("'unsafe-eval'");

    const middleware = fs.readFileSync(path.join(process.cwd(), "middleware.ts"), "utf8");
    const layout = fs.readFileSync(path.join(process.cwd(), "app/layout.tsx"), "utf8");
    expect(middleware).toContain("crypto.randomUUID()");
    expect(middleware).toContain('requestHeaders.set("x-nonce", nonce)');
    expect(layout).toContain('headers()).get("x-nonce")');
    expect(layout).toContain("nonce={nonce}");
  });

  it("allows Stripe.js script load in built CSP", () => {
    expect(PRODUCTION_CSP).toContain("script-src");
    expect(PRODUCTION_CSP).toMatch(/script-src[^;]*https:\/\/js\.stripe\.com/);
    expect(PRODUCTION_CSP).toMatch(/script-src[^;]*https:\/\/\*\.js\.stripe\.com/);
  });

  it("allows Stripe Payment Element network + frames", () => {
    expect(PRODUCTION_CSP).toContain("https://merchant-ui-api.stripe.com");
    expect(PRODUCTION_CSP).toMatch(/frame-src[^;]*https:\/\/\*\.js\.stripe\.com/);
    expect(PRODUCTION_CSP).toMatch(/frame-src[^;]*https:\/\/hooks\.stripe\.com/);
  });

  it("does not duplicate CSP via vercel.json (next.config is SSOT)", () => {
    const vercelPath = path.join(process.cwd(), "vercel.json");
    const vercel = JSON.parse(fs.readFileSync(vercelPath, "utf8")) as { headers?: unknown[] };
    expect(vercel.headers).toBeUndefined();
  });
});
