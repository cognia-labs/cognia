import { sha256 } from "@noble/hashes/sha2.js"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { getDb } from "@/lib/db/schema"

/**
 * Who writes a backup file: this account's database, on this device. The
 * physical database name includes the runtime target; a routing generation is
 * left out, so switching away and back keeps the owner. Hashed, because the
 * file name is readable wherever the file is stored.
 */
export function backupOwner(deviceId?: string): string {
  const identity = [getActiveAccountId(), getDb().name, ...(deviceId ? [deviceId] : [])]
  return Array.from(sha256(new TextEncoder().encode(JSON.stringify(identity))), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("")
}
