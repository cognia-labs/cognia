/**
 * Where an account's on-disk SQLite IndexedDB store lives.
 *
 * File layout matches `crates/cognia-companion/src/backup.rs`:
 *   `<home>/durability/<accountId>/sqlite/store.sqlite`
 *   `<home>/durability/<accountId>/binary/<sha256>`
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/** Per-account durability root: `<home>/durability/<accountId>`. */
export function durabilityRoot(home: string, accountId: string): string {
  return path.join(home, "durability", encodeURIComponent(accountId))
}

/** Directory holding SQLite database files inside an account root. */
export function sqliteDir(root: string): string {
  return path.join(root, "sqlite")
}

/** Primary account SQLite database file inside an account root. */
export function sqliteFile(root: string): string {
  return path.join(sqliteDir(root), "store.sqlite")
}

/** The persistence home used by both serve and its operator commands. */
export function resolveServeHome(
  env: Record<string, string | undefined>,
  override?: string,
  userHome = os.homedir()
): string {
  return override ?? path.join(env.COGNIA_DATA_DIR || path.join(userHome, ".cognia"), "serve")
}

export function ensureDurabilityRoot(root: string): string {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  return root
}
