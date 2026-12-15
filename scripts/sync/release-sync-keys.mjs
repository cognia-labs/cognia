#!/usr/bin/env node
/**
 * pnpm release:sync-keys mirrors the plugin CLI public key into Tauri and
 * the renderer. The tag workflow calls the same checks before signing.
 */
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const SOURCE = join(root, "crates/cognia-cli/src/engine/release_key.rs")
const RUST_MIRROR = join(root, "src-tauri/src/cli_bridge/release_key.rs")
const TS_MIRROR = join(root, "lib/cli-bridge/embedded-pubkey.ts")

// The sentinel is a distinct constant and often occurs before the public key.
const KEY_RE = /^(pub const RELEASE_PUBLIC_KEY_BASE64: &str = ")([^"]*)";$/m
const TS_KEY_RE = /^(export const EMBEDDED_COGNIA_RELEASE_PUBKEY =\s*")([^"]*)"/m
const TS_FINGERPRINT_RE =
  /^(export const EMBEDDED_COGNIA_RELEASE_KEY_FINGERPRINT_SHA256 =\s*")([^"]*)"/m

export const placeholder = Buffer.alloc(32).toString("base64")

export function decodeReleaseKey(key) {
  const bytes = Buffer.from(key, "base64")
  if (bytes.length !== 32 || bytes.toString("base64") !== key)
    throw new Error("Expected a base64-encoded 32-byte plugin CLI public key")
  return bytes
}

function literal(text, pattern, file) {
  const match = text.match(pattern)
  if (!match) throw new Error(`Missing key declaration in ${file}`)
  return match[2]
}

function replaceLiteral(content, pattern, file, next) {
  const current = literal(content, pattern, file)
  return content.replace(
    pattern,
    (match, prefix) => prefix + next + match.slice(prefix.length + current.length)
  )
}

export function syncReleaseKeys(check = true) {
  const key = literal(readFileSync(SOURCE, "utf8"), KEY_RE, SOURCE)
  const fingerprint = createHash("sha256").update(decodeReleaseKey(key)).digest("hex")
  const rust = readFileSync(RUST_MIRROR, "utf8")
  const ts = readFileSync(TS_MIRROR, "utf8")
  const updates = [
    [RUST_MIRROR, rust, replaceLiteral(rust, KEY_RE, RUST_MIRROR, key)],
    [
      TS_MIRROR,
      ts,
      replaceLiteral(
        replaceLiteral(ts, TS_KEY_RE, TS_MIRROR, key),
        TS_FINGERPRINT_RE,
        TS_MIRROR,
        fingerprint
      ),
    ],
  ]
  for (const [file, before, after] of updates) {
    if (before === after) continue
    if (check) throw new Error(`DRIFT: ${file} is out of sync. Run pnpm release:sync-keys`)
    writeFileSync(file, after)
    console.log(`[release-sync-keys] updated ${file}`)
  }
  return key
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    syncReleaseKeys(process.argv.includes("--check"))
    console.log("[release-sync-keys] mirrors in sync")
  } catch (error) {
    console.error(`[release-sync-keys] ${error.message}`)
    process.exitCode = 1
  }
}
