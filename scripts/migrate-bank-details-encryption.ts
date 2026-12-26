import { createAdminClient } from "@/lib/supabase/admin";
import { encryptSensitive, isBankEncryptionConfigured } from "@/lib/wallet/crypto";

const PREFIX = "enc:v1:";
const apply = process.argv.includes("--apply");
const limitArg = process.argv.find((arg) => arg.startsWith("--limit="));
const offsetArg = process.argv.find((arg) => arg.startsWith("--offset="));
const limit = limitArg ? Number(limitArg.split("=")[1]) : 500;
const offset = offsetArg ? Number(offsetArg.split("=")[1]) : 0;

if (!Number.isInteger(limit) || limit < 1 || limit > 5000) {
  throw new Error("--limit must be an integer between 1 and 5000.");
}
if (!Number.isInteger(offset) || offset < 0) {
  throw new Error("--offset must be a non-negative integer.");
}

if (apply && !isBankEncryptionConfigured()) {
  throw new Error("BANK_DETAILS_ENCRYPTION_KEY must be configured before applying encryption.");
}

const admin = createAdminClient();
const { data: rows, error } = await admin
  .from("withdraw_methods")
  .select("id, user_id, sort_code, account_number")
  .eq("provider", "bank_account")
  .order("id", { ascending: true })
  .range(offset, offset + limit - 1);

if (error) {
  throw new Error(`Unable to inspect bank account records: ${error.message}`);
}

let plaintextRows = 0;
let encryptedRows = 0;
let skippedRows = 0;
let updatedRows = 0;
let skippedConcurrentChanges = 0;

for (const row of rows ?? []) {
  if (!row.sort_code || !row.account_number) {
    skippedRows += 1;
    continue;
  }

  const sortCodeEncrypted = row.sort_code.startsWith(PREFIX);
  const accountNumberEncrypted = row.account_number.startsWith(PREFIX);

  if (sortCodeEncrypted && accountNumberEncrypted) {
    encryptedRows += 1;
    continue;
  }

  plaintextRows += 1;
  if (!apply) continue;

  // Optimistic compare-and-set prevents overwriting a bank account changed
  // after this script read it. Never log or print any bank detail.
  const { data: updated, error: updateError } = await admin
    .from("withdraw_methods")
    .update({
      sort_code: sortCodeEncrypted ? row.sort_code : encryptSensitive(row.sort_code),
      account_number: accountNumberEncrypted ? row.account_number : encryptSensitive(row.account_number),
    })
    .eq("id", row.id)
    .eq("user_id", row.user_id)
    .eq("sort_code", row.sort_code)
    .eq("account_number", row.account_number)
    .select("id")
    .maybeSingle();

  if (updateError) {
    throw new Error(`Unable to encrypt bank account record ${row.id}: ${updateError.message}`);
  }
  if (updated) updatedRows += 1;
  else skippedConcurrentChanges += 1;
}

console.log(
  JSON.stringify({
    mode: apply ? "apply" : "dry-run",
    offset,
    inspected: rows?.length ?? 0,
    alreadyEncrypted: encryptedRows,
    needsEncryption: plaintextRows,
    skippedIncomplete: skippedRows,
    updated: updatedRows,
    skippedConcurrentChanges,
    hasMore: (rows?.length ?? 0) === limit,
  }),
);
