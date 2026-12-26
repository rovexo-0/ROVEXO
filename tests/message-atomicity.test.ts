import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  resolve(process.cwd(), "supabase/migrations/20261226040000_atomic_message_append.sql"),
  "utf8",
);
const store = readFileSync(resolve(process.cwd(), "lib/messages/store.ts"), "utf8");

describe("atomic conversation message append", () => {
  it("locks the conversation, derives sender role, validates reply target and updates unread counters transactionally", () => {
    expect(migration).toContain("from public.conversations");
    expect(migration).toContain("for update");
    expect(migration).toContain("v_sender_role := 'buyer'");
    expect(migration).toContain("v_sender_role := 'seller'");
    expect(migration).toContain("buyer_unread_count + 1");
    expect(migration).toContain("seller_unread_count + 1");
    expect(migration).toContain("reply target does not belong to this conversation");
  });

  it("uses the service-only RPC instead of stale read-modify-write counters", () => {
    expect(store).toContain('rpc("append_message_atomic"');
    expect(store).not.toContain("buyer_unread_count: isBuyer");
    expect(store).not.toContain("seller_unread_count: isBuyer");
  });
});
