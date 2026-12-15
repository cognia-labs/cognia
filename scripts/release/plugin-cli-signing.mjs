#!/usr/bin/env node
/** Sign the raw plugin CLI archives and independently verify the draft copies. */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from "node:crypto"
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { decodeReleaseKey, placeholder, syncReleaseKeys } from "../sync/release-sync-keys.mjs"

export const PLUGIN_CLI_TARGETS = Object.freeze([
  "aarch64-apple-darwin",
  "x86_64-apple-darwin",
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
  "x86_64-pc-windows-msvc",
])

// A separate public pin lets CI start publishing signed artifacts before
// enabling strict clients. Once embedded, the client's key is authoritative.
function releasePolicy() {
  const embedded = syncReleaseKeys()
  const staged = process.env.COGNIA_PLUGIN_CLI_PUBLIC_KEY
  if (staged === placeholder) throw new Error("A staged public key cannot be the placeholder")
  if (embedded !== placeholder && staged && staged !== embedded)
    throw new Error("Staged and embedded plugin CLI public keys disagree")
  const pin = staged || embedded
  if (pin === placeholder) return { mode: "checksum-only" }
  const publicKey = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), decodeReleaseKey(pin)]),
    format: "der",
    type: "spki",
  })
  return { mode: embedded === placeholder ? "staged" : "active", publicKey }
}

function signingKey(publicKey) {
  const pem = process.env.COGNIA_PLUGIN_CLI_SIGNING_KEY
  if (!publicKey && !pem) return
  if (!publicKey) throw new Error("Configure the plugin CLI public key before signing")
  if (!pem) throw new Error("Missing COGNIA_PLUGIN_CLI_SIGNING_KEY")
  let key
  try {
    key = createPrivateKey(pem)
  } catch {
    throw new Error("Invalid plugin CLI signing key. Expected an Ed25519 PEM private key")
  }
  if (key.asymmetricKeyType !== "ed25519" || !createPublicKey(key).equals(publicKey))
    throw new Error("Plugin CLI signing key does not match the trusted Ed25519 public key")
  return key
}

export function checkPluginCliArchives(dir, { signArchives = false } = {}) {
  const { publicKey, mode } = releasePolicy()
  const signer = signArchives ? signingKey(publicKey) : undefined
  const archives = PLUGIN_CLI_TARGETS.map((triple) => `cognia-${triple}.tar.gz`)
  for (const name of readdirSync(dir)) {
    if (/^cognia-.*\.tar\.gz(\.sig)?$/.test(name) && !archives.includes(name.replace(/\.sig$/, "")))
      throw new Error(`Unexpected archive in plugin CLI release: ${name}`)
  }
  const checksums = readFileSync(join(dir, "checksums.txt"), "utf8").replaceAll("\r\n", "\n")
  const entries = checksums.trimEnd().split("\n")
  if (entries.length !== PLUGIN_CLI_TARGETS.length)
    throw new Error("Invalid plugin CLI checksum count")
  for (const name of archives) {
    const path = join(dir, name)
    const bytes = readFileSync(path)
    const digest = createHash("sha256").update(bytes).digest("hex")
    if (!bytes.length || !entries.includes(`${digest}  ${name}`))
      throw new Error(`Missing or incorrect SHA-256 for ${name}`)
    const signaturePath = path + ".sig"
    if (!publicKey) {
      if (existsSync(signaturePath))
        throw new Error(`Unexpected signature for ${name} without a trusted public key`)
      continue
    }
    if (signer) writeFileSync(signaturePath, sign(null, bytes, signer))
    const signature = readFileSync(signaturePath)
    if (signature.length !== 64 || !verify(null, bytes, publicKey, signature))
      throw new Error(`Invalid Ed25519 signature for ${name}`)
  }
  return mode
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [, , command, directory] = process.argv
    if (!["sign", "verify"].includes(command) || !directory)
      throw new Error("Usage: plugin-cli-signing.mjs <sign|verify> <directory>")
    const mode = checkPluginCliArchives(directory, { signArchives: command === "sign" })
    if (mode === "checksum-only")
      console.warn("::warning::Plugin CLI signing is unprovisioned (checksum-only)")
    else console.log(`Verified Ed25519 signatures for all plugin CLI targets (${mode})`)
  } catch (error) {
    console.error(`[plugin-cli-signing] ${error.message}`)
    process.exitCode = 1
  }
}
