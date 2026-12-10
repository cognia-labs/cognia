#!/usr/bin/env node
/**
 * Release gate for the signed update catalog trust root (HU-09).
 *
 * Subcommands:
 *   validate [--env VAR]            Assert the configured trust root env var is a
 *                                   valid, non-expired TUF root payload.
 *   verify-export <dir> [--env VAR] Read-only check that the static export under
 *                                   <dir> actually embeds the configured trust root.
 *   verify-binary <path> [--env VAR] Read-only check that a compiled binary embeds
 *                                   the configured trust root.
 */

import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HEX_64 = /^[0-9a-f]{64}$/i

export function parseTrustRootValue(raw) {
  if (!raw || typeof raw !== "string" || !raw.trim()) {
    throw new Error("Update trust root environment variable is missing or empty")
  }
  const trimmed = raw.trim()
  let decoded
  try {
    decoded = trimmed.startsWith("{") ? trimmed : Buffer.from(trimmed, "base64").toString("utf8")
  } catch (error) {
    throw new Error(`Update trust root is not valid base64: ${error.message}`)
  }
  let parsed
  try {
    parsed = JSON.parse(decoded)
  } catch (error) {
    throw new Error(`Update trust root is not valid JSON: ${error.message}`)
  }
  if (parsed?._type !== "root") {
    throw new Error(`Update trust root _type must be "root", got ${String(parsed?._type)}`)
  }
  if (
    typeof parsed.version !== "number" ||
    !Number.isInteger(parsed.version) ||
    parsed.version < 1
  ) {
    throw new Error(
      `Update trust root version must be a positive integer, got ${String(parsed.version)}`
    )
  }
  if (!parsed.keys || typeof parsed.keys !== "object" || Object.keys(parsed.keys).length === 0) {
    throw new Error("Update trust root must declare at least one public key")
  }
  const publicKeys = []
  for (const [keyId, entry] of Object.entries(parsed.keys)) {
    if (entry?.keytype !== "ed25519") {
      throw new Error(`Update trust root key "${keyId}" must have keytype "ed25519"`)
    }
    const pub = entry?.keyval?.public ?? entry?.publicKey
    if (typeof pub !== "string" || !HEX_64.test(pub)) {
      throw new Error(`Update trust root key "${keyId}" must carry a 64-hex Ed25519 public key`)
    }
    publicKeys.push(pub)
  }
  for (const roleName of ["root", "targets", "snapshot", "timestamp"]) {
    const role = parsed.roles?.[roleName]
    if (!role || !Array.isArray(role.keyids) || role.keyids.length === 0) {
      if (roleName === "root" || roleName === "targets") {
        throw new Error(`Update trust root must declare ${roleName} role keyids`)
      }
      continue
    }
    if (
      typeof role.threshold !== "number" ||
      !Number.isInteger(role.threshold) ||
      role.threshold < 1
    ) {
      throw new Error(`Update trust root role "${roleName}" threshold must be an integer >= 1`)
    }
    for (const id of role.keyids) {
      if (!(id in parsed.keys)) {
        throw new Error(`Update trust root role "${roleName}" references unknown keyid "${id}"`)
      }
    }
  }
  if (typeof parsed.expires !== "string" || Number.isNaN(Date.parse(parsed.expires))) {
    throw new Error(
      `Update trust root expires must be a valid RFC 3339 date, got ${String(parsed.expires)}`
    )
  }
  if (Date.parse(parsed.expires) <= Date.now()) {
    throw new Error(`Update trust root expired at ${parsed.expires}`)
  }
  return { raw: trimmed, payload: parsed, keyIds: Object.keys(parsed.keys), publicKeys }
}

function collectFiles(dir, predicate) {
  const results = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...collectFiles(full, predicate))
    } else if (entry.isFile() && predicate(full)) {
      results.push(full)
    }
  }
  return results
}

export function verifyStaticExportContainsTrustRoot(exportDir, rawRoot) {
  const { raw, keyIds, publicKeys } = parseTrustRootValue(rawRoot)
  const chunksDir = path.join(exportDir, "_next", "static")
  let scanRoot = chunksDir
  try {
    if (!statSync(chunksDir).isDirectory()) scanRoot = exportDir
  } catch {
    scanRoot = exportDir
  }
  const files = collectFiles(scanRoot, (file) => file.endsWith(".js") || file.endsWith(".mjs"))
  // Require the full configured trust-root payload (or every 64-hex public key
  // when injected as JSON) — never accept an accidental short keyId substring.
  for (const file of files) {
    const contents = readFileSync(file, "utf8")
    if (
      contents.includes(raw) ||
      (raw.startsWith("{") && publicKeys.every((pub) => contents.includes(pub)))
    ) {
      return { matchedFile: file, keyIds }
    }
  }
  throw new Error(
    `Built export at ${exportDir} does not embed the configured update trust root (${keyIds.join(", ")})`
  )
}

export function verifyBinaryContainsTrustRoot(binaryPath, rawRoot) {
  const { raw, keyIds, publicKeys } = parseTrustRootValue(rawRoot)
  const bytes = readFileSync(binaryPath)
  if (
    bytes.includes(Buffer.from(raw, "utf8")) ||
    (raw.startsWith("{") && publicKeys.every((pub) => bytes.includes(Buffer.from(pub, "utf8"))))
  ) {
    return { matchedNeedle: raw, keyIds }
  }
  throw new Error(
    `Compiled binary ${binaryPath} does not embed the configured update trust root (${keyIds.join(", ")})`
  )
}

function main(argv) {
  const [command, ...rest] = argv
  let envName =
    command === "verify-binary" ? "COGNIA_UPDATE_TRUST_ROOT" : "NEXT_PUBLIC_UPDATE_TRUST_ROOT"
  const positional = []
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--env" && rest[i + 1]) {
      envName = rest[i + 1]
      i += 1
    } else {
      positional.push(rest[i])
    }
  }
  const raw = process.env[envName]
  if (command === "validate") {
    const { payload, keyIds } = parseTrustRootValue(raw)
    console.log(
      `[trust-root] valid ${envName}: v${payload.version}, keys=${keyIds.join(",")}, expires=${payload.expires}`
    )
    return
  }
  if (command === "verify-export") {
    const dir = positional[0] || "out"
    const res = verifyStaticExportContainsTrustRoot(dir, raw)
    console.log(
      `[trust-root] verified static export ${dir} (${res.matchedFile}, keys=${res.keyIds.join(",")})`
    )
    return
  }
  if (command === "verify-binary") {
    const bin = positional[0]
    if (!bin) throw new Error("verify-binary requires a path argument")
    const res = verifyBinaryContainsTrustRoot(bin, raw)
    console.log(`[trust-root] verified binary ${bin} (keys=${res.keyIds.join(",")})`)
    return
  }
  throw new Error(
    "Usage: require-update-trust-root.mjs <validate|verify-export <dir>|verify-binary <path>> [--env VAR]"
  )
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(`[trust-root] FAIL: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
