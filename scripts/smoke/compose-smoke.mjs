#!/usr/bin/env node
/**
 * End-to-end smoke for the compose suite (ADR-0059 P0.4 / W6 / F2).
 *
 * Runs identically on Windows (PowerShell / Git Bash) and CI — Node 22 globals
 * (`fetch`, `WebSocket`), no bash/PowerShell duplication. Assumes the compose
 * stack is already up (`docker compose up -d --wait`); this script only drives
 * and asserts. Exit 0 on success, 1 otherwise.
 *
 * The server tier includes services. TLS and IM each extend server.
 * Cloud and persons run independently.
 *   --tier services  (default)  signaling + share only. No secrets beyond
 *                               SHARE_UPLOAD_SECRET.
 *   --tier server               + cognia-server (pair → chat → agent → webhook).
 *                               Added by ADR-0059 W6 (D6).
 *   --tier tls                  + Caddy front door. Added by F2 (D7).
 *   --tier im                   + a configured OneBot reverse-WS event → brain
 *                               AI turn → outbound action. Added by F6/H8.
 *   --tier cloud               a multi-tenant gateway + collab-server: the
 *                              account plane (claim, invite, accept). Needs
 *                              COGNIA_CLOUD_SERVER_URL (default
 *                              https://localhost:27894), COLLAB_URL (default
 *                              http://localhost:8080) and either the OIDC
 *                              fixture (COGNIA_SMOKE_OIDC_E2E_TOKEN_URL) or two
 *                              pre-minted tokens (COGNIA_SMOKE_OWNER_TOKEN,
 *                              COGNIA_SMOKE_MEMBER_TOKEN). Bootstrap needs
 *                              COGNIA_SMOKE_BOOTSTRAP_CREDENTIAL once.
 *   --tier persons            two OIDC persons of one org on one multi-tenant
 *                              Host (plan §9a, P6f): partition isolation,
 *                              HostState sessions without a Host admin lease,
 *                              the P5 dormancy codes, tool-less member chat,
 *                              sandboxed member agents (with gVisor), the
 *                              operator's persons list and purge. Needs the org and both people
 *                              seeded with cognia-collab-bootstrap (Logto org
 *                              id included) and the OIDC fixture. Env: see
 *                              PERSONS_* below.
 *
 * Env knobs:
 *   COGNIA_SMOKE_CHAT  fixture for the local Anthropic fixture, or real
 *                      with COGNIA_SMOKE_CHAT_MODEL and a Host-sealed key
 *   COGNIA_SMOKE_CHAT_FIXTURE_URL  optional loopback fixture origin
 *   SIGNALING_URL   default http://localhost:7892
 *   SHARE_URL       default http://localhost:8787
 *   SHARE_UPLOAD_SECRET   required for the share write/delete roundtrip
 *   COGNIA_SERVER_URL     default https://localhost:27890
 *   COMPOSE_FILE_PATH     compose file for in-container exec (resolved
 *                         against the repo root, so cwd doesn't matter)
 *   COGNIA_SMOKE_EXEC     override the in-container exec prefix entirely —
 *                         lets tier 2 run on k8s, e.g.
 *                         COGNIA_SMOKE_EXEC="kubectl -n cognia-kind exec -i cognia-server-0 --"
 *   COGNIA_SMOKE_ONEBOT_ADAPTER_ID   enabled reverse-WS adapter already seeded
 *   COGNIA_SMOKE_ONEBOT_BEARER       its configured onebotBearer credential
 */

import process from "node:process"
import { randomBytes, randomUUID, webcrypto } from "node:crypto"
import http from "node:http"
import https from "node:https"
import { readFileSync } from "node:fs"
import { execFile as execFileCb } from "node:child_process"
import { finished } from "node:stream/promises"
import { promisify } from "node:util"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import path from "node:path"

import {
  authorizationHeaders,
  createDeviceSession,
  deviceProof,
  hostStateAction,
  newDeviceKeys,
  parsePairPayload,
  partitionAccountId,
  registerDevice,
  sessionStateChannel,
  signInDevice,
  socketTicket,
} from "./lib/host-device.mjs"
import { checkWebEdgeContract } from "./web-edge-contract.mjs"

const execFile = promisify(execFileCb)

if (typeof globalThis.WebSocket !== "function") {
  console.error("[smoke] FAIL: globalThis.WebSocket is undefined — needs Node 22+")
  process.exit(1)
}

// ---------------------------------------------------------------------------
// CLI + helpers
// ---------------------------------------------------------------------------

const TIERS = ["services", "server", "tls", "im", "cloud", "persons"]
function parseTier() {
  const i = process.argv.indexOf("--tier")
  const t = i >= 0 ? process.argv[i + 1] : "services"
  if (!TIERS.includes(t)) fatal(`unknown --tier ${t} (want one of: ${TIERS.join(", ")})`)
  return t
}

const SIGNALING_URL = process.env.SIGNALING_URL ?? "http://localhost:7892"
const SHARE_URL = process.env.SHARE_URL ?? "http://localhost:8787"

let failures = 0
function log(...a) {
  console.log("[smoke]", ...a)
}
function skip(msg) {
  console.log("[smoke] SKIP:", msg)
}
function fatal(msg) {
  console.error("[smoke] FAIL:", msg)
  process.exit(1)
}
function check(cond, msg) {
  if (cond) {
    log("  ok:", msg)
  } else {
    console.error("[smoke]  FAIL:", msg)
    failures++
  }
}

function smokeFetch(url, init = {}) {
  return fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(30_000) })
}

/** Poll an HTTP endpoint until it responds ok or the deadline passes. */
async function waitForHealthz(base, { tries = 30, intervalMs = 1000 } = {}) {
  for (let i = 0; i < tries; i++) {
    const started = Date.now()
    try {
      const res = await smokeFetch(`${base}/healthz`, { signal: AbortSignal.timeout(intervalMs) })
      if (res.ok) return await res.json()
    } catch {
      // not up yet
    }
    if (i + 1 < tries) await delay(Math.max(0, intervalMs - (Date.now() - started)))
  }
  fatal(`${base}/healthz did not become healthy in ${tries * intervalMs}ms`)
}

// ---------------------------------------------------------------------------
// Tier 1 — services
// ---------------------------------------------------------------------------

async function shareRoundtrip() {
  const secret = process.env.SHARE_UPLOAD_SECRET
  if (!secret) {
    skip("SHARE_UPLOAD_SECRET unset — share write/delete roundtrip not exercised")
    return
  }
  const envelope = {
    v: 1,
    alg: "AES-GCM",
    iv: "AAAAAAAAAAAAAAAA",
    ciphertext: "Y2lwaGVydGV4dA==",
    checksum: "deadbeef",
  }
  // Create
  const created = await smokeFetch(`${SHARE_URL}/v1/share`, {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
    body: JSON.stringify({ envelope, ttlSeconds: 300 }),
  })
  check(created.status === 201, `POST /v1/share → 201 (got ${created.status})`)
  const { code, ownerToken } = await created.json()
  check(typeof code === "string" && code.length === 12, `share code is 12 chars (got ${code})`)

  // Read (public)
  const read = await smokeFetch(`${SHARE_URL}/v1/share/${code}`)
  check(read.status === 200, `GET /v1/share/${code} → 200 (got ${read.status})`)
  const readBody = await read.json()
  check(
    readBody?.envelope?.ciphertext === envelope.ciphertext,
    "read envelope round-trips the ciphertext"
  )

  // Delete (owner)
  const del = await smokeFetch(`${SHARE_URL}/v1/share/${code}`, {
    method: "DELETE",
    headers: { "X-Owner-Token": ownerToken },
  })
  check(del.status === 200 || del.status === 204, `DELETE → 2xx (got ${del.status})`)
  const gone = await smokeFetch(`${SHARE_URL}/v1/share/${code}`)
  check(gone.status === 404, `GET after delete → 404 (got ${gone.status})`)
}

function socketInbox() {
  const frames = []
  const readers = new Set()
  let closed = false
  return {
    push(frame) {
      const reader = readers.values().next().value
      if (reader) reader(frame)
      else if (!closed) frames.push(frame)
    },
    next(ms) {
      if (frames.length) return Promise.resolve(frames.shift())
      if (closed) return Promise.resolve(null)
      return new Promise((resolve) => {
        const finish = (value) => {
          readers.delete(finish)
          clearTimeout(timer)
          resolve(value)
        }
        const timer = setTimeout(() => finish(null), ms)
        readers.add(finish)
      })
    },
    close() {
      closed = true
      for (const reader of readers) reader(null)
    },
  }
}

export function jsonSocket(label, url = `${SIGNALING_URL.replace(/^http/, "ws")}/signaling`) {
  const ws = new WebSocket(url)
  const inbox = socketInbox()
  ws.addEventListener("message", (event) => {
    try {
      inbox.push(JSON.parse(event.data.toString()))
    } catch {
      inbox.close()
      ws.close()
    }
  })
  const close = () => {
    inbox.close()
    ws.close()
  }
  return {
    label,
    open: (timeoutMs = 10_000) =>
      new Promise((resolve, reject) => {
        const fail = (reason) => {
          clearTimeout(timer)
          inbox.close()
          reject(new Error(`ws[${label}] ${reason}`))
        }
        const timer = setTimeout(() => fail("open timed out"), timeoutMs)
        ws.addEventListener(
          "open",
          () => {
            clearTimeout(timer)
            resolve()
          },
          { once: true }
        )
        ws.addEventListener("error", () => fail("error"), { once: true })
        ws.addEventListener("close", () => fail("closed"), { once: true })
      }),
    send: (f) => ws.send(JSON.stringify(f)),
    next: (ms = 2000) => inbox.next(ms),
    close,
  }
}

function signalingFields(fields) {
  const parts = []
  for (const value of fields) {
    const field = Buffer.from(String(value))
    const length = Buffer.alloc(4)
    length.writeUInt32BE(field.byteLength)
    parts.push(length, field)
  }
  return Buffer.concat(parts)
}

async function signalingIdentity() {
  const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])
  return {
    privateKey: pair.privateKey,
    publicKey: Buffer.from(await webcrypto.subtle.exportKey("raw", pair.publicKey)).toString(
      "base64url"
    ),
  }
}

async function signalingRoom() {
  const [desktop, mobile] = await Promise.all([signalingIdentity(), signalingIdentity()])
  const roomNonce = randomBytes(16).toString("base64url")
  const notAfter = Date.now() + 60_000
  const digest = await webcrypto.subtle.digest(
    "SHA-256",
    signalingFields([roomNonce, desktop.publicKey, mobile.publicKey, notAfter])
  )
  const roomId = Buffer.from(digest).toString("base64url")
  return {
    descriptor: {
      roomId,
      roomNonce,
      desktopSigningKey: desktop.publicKey,
      mobileSigningKey: mobile.publicKey,
      notAfter,
    },
    desktop,
    mobile,
  }
}

async function signalingSubscribe(room, role, challenge) {
  const ecdh = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])
  const proof = {
    roomId: room.descriptor.roomId,
    role,
    sessionId: randomBytes(16).toString("base64url"),
    epoch: randomBytes(16).toString("base64url"),
    issuedAt: Date.now(),
    challenge,
    ecdhPublicKey: Buffer.from(await webcrypto.subtle.exportKey("raw", ecdh.publicKey)).toString(
      "base64url"
    ),
  }
  const signature = await webcrypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    room[role].privateKey,
    signalingFields([
      proof.roomId,
      proof.role,
      proof.sessionId,
      proof.epoch,
      proof.issuedAt,
      proof.challenge,
      proof.ecdhPublicKey,
    ])
  )
  return {
    kind: "subscribe",
    descriptor: room.descriptor,
    proof: { ...proof, signature: Buffer.from(signature).toString("base64url") },
  }
}

async function signalingRelay({ openTimeoutMs = 10_000 } = {}) {
  const a = jsonSocket("A")
  const b = jsonSocket("B")
  try {
    await Promise.all([a.open(openTimeoutMs), b.open(openTimeoutMs)])
    const [aChallenge, bChallenge, room] = await Promise.all([a.next(), b.next(), signalingRoom()])
    if (aChallenge?.kind !== "challenge" || bChallenge?.kind !== "challenge")
      throw new Error("both signaling peers must receive a challenge")
    a.send(await signalingSubscribe(room, "desktop", aChallenge.challenge))
    const aSubbed = await a.next()
    check(aSubbed?.kind === "subscribed", "A subscribed")
    b.send(await signalingSubscribe(room, "mobile", bChallenge.challenge))
    const bSubbed = await b.next()
    check(bSubbed?.kind === "subscribed", "B subscribed")
    const payload = JSON.stringify({ ciphertext: "opaque" })
    b.send({ kind: "relay", rendezvousId: room.descriptor.roomId, payload })
    // A receives peerJoined then relay (order: drain until relay).
    let relayed = null
    for (let i = 0; i < 4 && !relayed; i++) {
      const f = await a.next()
      if (f?.kind === "relay") relayed = f
    }
    check(relayed?.payload === payload, "A received B's relayed payload")
  } finally {
    a.close()
    b.close()
  }
}

async function metricsShape() {
  for (const [base, fragment] of [
    [SIGNALING_URL, "signaling_uptime_seconds"],
    [SHARE_URL, "share_"],
  ]) {
    const res = await smokeFetch(`${base}/metrics`)
    check(res.ok, `${base}/metrics → 200`)
    const text = await res.text()
    check(text.includes(fragment), `${base}/metrics contains "${fragment}"`)
  }
}

async function tierServices() {
  log("tier: services")
  const sh = await waitForHealthz(SIGNALING_URL)
  check(sh?.ok === true, "signaling /healthz ok")
  const shh = await waitForHealthz(SHARE_URL)
  check(shh?.ok === true, "share /healthz ok")
  await shareRoundtrip()
  await signalingRelay()
  await metricsShape()
}

// ---------------------------------------------------------------------------
// Tier 2 — cognia-server (ADR-0059 W6 / D6)
//
// The Phase-1 exit gate: a client pairs against the container and the brain
// executes the data plane server-side. The service-only external-agent arms
// are driven from INSIDE the container (`docker compose exec` + loopback
// curl) because service tokens are loopback-gated by design.
// ---------------------------------------------------------------------------

const SERVER_URL = process.env.COGNIA_SERVER_URL ?? "https://localhost:27890"
// Resolve the compose file against the repo root (this file lives at
// scripts/smoke/), so tiers 2/3 work from any cwd.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const COMPOSE_FILE = path.resolve(
  REPO_ROOT,
  process.env.COMPOSE_FILE_PATH ?? "deploy/compose/docker-compose.yml"
)
const COMMAND_MANIFEST = JSON.parse(
  readFileSync(path.join(REPO_ROOT, "protocol/companion-commands.json"), "utf8")
)
const COMMANDS = new Map(COMMAND_MANIFEST.commands.map((command) => [command.name, command]))
// The Headless catalog cognia-server embeds (cognia-headless-contract
// include_bytes!s this file), so healthz must report exactly its version,
// hash and size when the image was built from this checkout.
const HEADLESS_CATALOG = JSON.parse(
  readFileSync(path.join(REPO_ROOT, "crates/cognia-cli/assets/host-command-catalog.json"), "utf8")
)

/**
 * Run a command INSIDE the cognia-server container → stdout.
 * Default transport is `docker compose exec`; COGNIA_SMOKE_EXEC swaps the
 * whole prefix so the same tier runs on k8s (kubectl exec) or anything else
 * that can reach the container's loopback.
 */
async function composeExec(argv, { timeoutMs = 60_000 } = {}) {
  const override = process.env.COGNIA_SMOKE_EXEC?.trim()
  const prefix = override
    ? override.split(/\s+/)
    : [
        "docker",
        "compose",
        ...(!process.env.COMPOSE_FILE || process.env.COMPOSE_FILE_PATH ? ["-f", COMPOSE_FILE] : []),
        ...(process.env.COMPOSE_PROFILES ? [] : ["--profile", "server"]),
        "exec",
        "-T",
        "cognia-server",
      ]
  try {
    const { stdout } = await execFile(prefix[0], [...prefix.slice(1), ...argv], {
      cwd: override ? undefined : path.join(REPO_ROOT, "deploy/compose"),
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 4 * 1024 * 1024,
    })
    return stdout
  } catch (error) {
    throw new Error(`${argv[0]} failed (${error.code ?? error.signal ?? "unknown"})`)
  }
}

async function withRateLimit(send, signal) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    const response = await send()
    signal.throwIfAborted()
    if (response.status !== 429 || attempt >= 5) return response
    const problem = await response
      .clone()
      .json()
      .catch(() => null)
    signal.throwIfAborted()
    if (problem?.code !== "rate_limited") return response
    const seconds = Number(
      problem?.details?.retryAfterSeconds ?? response.headers.get("retry-after") ?? 1
    )
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 60) return response
    await response.body?.cancel()
    await delay(seconds * 1000, undefined, { signal })
  }
}

function deviceFetch(url, init = {}) {
  const signal = init.signal ?? AbortSignal.timeout(30_000)
  return withRateLimit(() => smokeFetch(url, { ...init, signal }), signal)
}

/**
 * Canonical DPoP RPC against the published port (`auth.baseUrl` when the
 * device belongs to another Host, as in the persons tier).
 */
async function rpc(name, args, auth, signal = AbortSignal.timeout(60_000)) {
  const path = `/api/_rpc/${name}`
  const headers = { "Content-Type": "application/json" }
  if (COMMANDS.get(name)?.idempotency === "required") headers["Idempotency-Key"] = randomUUID()
  const res = await withRateLimit(async () => {
    const current = auth.session ? await auth.session.auth() : auth
    return smokeFetch(`${current.baseUrl ?? SERVER_URL}${path}`, {
      method: "POST",
      headers: { ...headers, ...(await authorizationHeaders(current, "POST", path)) },
      body: JSON.stringify(args ?? {}),
      signal,
    })
  }, signal)
  const envelope = await res.json().catch(() => null)
  signal.throwIfAborted()
  // The device plane answers `{requestId, result}`; errors are problem
  // documents without it. Unwrap the way the real client does
  // (lib/tauri/transport-companion.ts), so callers read the result itself.
  const body =
    res.ok && envelope !== null && typeof envelope === "object" && Object.hasOwn(envelope, "result")
      ? envelope.result
      : envelope
  return { status: res.status, body, envelope }
}

/** Loopback RPC from inside the container (service scope). */
async function containerRpc(name, args, token) {
  const response = await containerRpcResponse(name, args, token)
  return response.body
}

async function containerRpcResponse(name, args, token) {
  const port = (process.env.COGNIA_SMOKE_EXEC?.trim() && process.env.COGNIA_PORT) || "27890"
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535)
    throw new Error("COGNIA_PORT must be an internal port between 1 and 65535")
  const idempotency =
    COMMANDS.get(name)?.idempotency === "required" ? ["-H", `Idempotency-Key: ${randomUUID()}`] : []
  const out = await composeExec([
    "curl",
    "-sk",
    "-X",
    "POST",
    `https://127.0.0.1:${port}/internal/_rpc/${name}`,
    "-H",
    `Authorization: Bearer ${token}`,
    "-H",
    "Content-Type: application/json",
    ...idempotency,
    "-d",
    JSON.stringify(args ?? {}),
    "-w",
    "\n%{http_code}",
  ])
  const lines = out.trimEnd().split("\n")
  const status = Number(lines.pop())
  const rawBody = lines.join("\n")
  try {
    return { status, body: JSON.parse(rawBody) }
  } catch {
    return { status, body: rawBody.trim() }
  }
}

async function headlessContractGuards(health) {
  const expected = HEADLESS_CATALOG
  check(
    health?.headlessContract?.schemaVersion === expected.schemaVersion,
    `healthz reports Headless contract v${expected.schemaVersion} (got v${health?.headlessContract?.schemaVersion})`
  )
  check(
    health?.headlessContract?.catalogHash === expected.catalogHash,
    `healthz reports this checkout's Headless catalog hash (got ${health?.headlessContract?.catalogHash})`
  )
  check(
    health?.headlessContract?.commandCount === expected.commands.length,
    `healthz reports all ${expected.commands.length} Headless commands (got ${health?.headlessContract?.commandCount})`
  )
  const token = (await composeExec(["cognia-server", "issue-service-token"])).trim()
  const invalid = await containerRpcResponse("mcp_oauth_status", {}, token)
  check(invalid.status === 422, `invalid Headless input → 422 (got ${invalid.status})`)
  check(
    invalid.body?.code === "contract_input_violation",
    "invalid Headless input uses the strict contract envelope"
  )
  check(
    !JSON.stringify(invalid.body?.details ?? {}).includes("serverName"),
    "contract diagnostics do not echo rejected values"
  )
}

async function waitForServerHealthz() {
  return waitForHealthz(SERVER_URL, { tries: 60, intervalMs: 2000 })
}

/** Readiness includes bootstrap completion and required runtimes, unlike bridge hello. */
export async function waitForBrainReady({ tries = 60, intervalMs = 2000 } = {}) {
  let lastChecks
  for (let i = 0; i < tries; i++) {
    const started = Date.now()
    try {
      const res = await smokeFetch(`${SERVER_URL}/readyz`, {
        signal: AbortSignal.timeout(intervalMs),
      })
      const body = await res.json()
      if (res.ok && body?.status === "ready") return body
      lastChecks = body?.checks
    } catch {
      // The HTTP server or its brain may still be starting.
    }
    if (i + 1 < tries) await delay(Math.max(0, intervalMs - (Date.now() - started)))
  }
  throw new Error(
    `host required runtimes never became ready (/readyz): ${JSON.stringify(lastChecks ?? {})}`
  )
}

async function pairDevice() {
  // The smoke registers over the published port, not through a relay, so it
  // accepts a relay-less invitation: without --direct `pair` refuses one
  // (ADR-0224 A2), and a CI runner need not reach the relay.
  const out = await composeExec([
    "cognia-server",
    "pair",
    "--device-name",
    "smoke",
    "--direct",
    "--no-qr",
  ])
  // cgnp4 when the runner can reach the relay, cgnp3 when it cannot; both
  // carry the direct fields registered against below.
  const payload = parsePairPayload(out)
  check(!!payload, "pair subcommand printed a cgnp3 or cgnp4 payload")
  if (!payload) return null
  check(payload.mode === "owner-invitation", "pair payload uses Owner invitation mode")
  const config = await smokeFetch(`${SERVER_URL}/api/auth/config`).then((response) =>
    response.json()
  )
  check(config.hostId === payload.host, "auth config Host matches the pair payload")
  const keys = await newDeviceKeys()
  const deviceId = randomUUID()
  const registered = await registerDevice({
    baseUrl: SERVER_URL,
    tenantId: payload.tenant,
    invitation: payload.invitation,
    deviceId,
    displayName: "compose-smoke",
    keys,
    fetchImpl: deviceFetch,
  })
  check(
    registered.status === 200,
    `POST /api/auth/device/register → 200 (got ${registered.status})`
  )
  const body = registered.body
  check(
    body?.signaling?.roomDescriptor?.mobileSigningKey === keys.signalingPublicKey,
    "registration returned the bound signaling descriptor"
  )
  const signedIn = await signInDevice({
    baseUrl: SERVER_URL,
    tenantId: payload.tenant,
    deviceId,
    privateKey: keys.auth.privateKey,
    fetchImpl: deviceFetch,
  })
  check(signedIn.status === 200, `POST /api/auth/token → 200 (got ${signedIn.status})`)
  if (!signedIn.auth) return null
  return {
    deviceId,
    privateKey: keys.auth.privateKey,
    accessToken: signedIn.auth.accessToken,
    accessJti: signedIn.auth.accessJti,
    signalingRoom: {
      descriptor: body?.signaling?.roomDescriptor,
      mobile: keys.signaling,
    },
  }
}

async function dataPlaneRoundtrip(jwt) {
  const pull = await rpc("sync_pull", { table: "sessions", since: 0 }, jwt)
  check(pull.status === 200, `sync_pull → 200 (got ${pull.status})`)
  check(Array.isArray(pull.body?.rows), "sync_pull delta has rows[] (answered by the brain)")

  // message_send only appends to a session the host already has, so create
  // one first through HostState, as a paired browser does for a new chat.
  const sessionId = await createHostSession(jwt)
  const marker = `smoke-${Date.now()}`
  const send = await rpc("message_send", { session_id: sessionId, content: marker }, jwt)
  check(send.status === 200, `message_send → 200 (got ${send.status})`)
  const read = await rpc("message_get_by_session", { session_id: sessionId }, jwt)
  check(
    // One page (ADR-0175 B3): `items`, each a StoredMessage whose text lives
    // in `parts`.
    read.body?.items?.some((row) =>
      row.parts?.some((part) => part?.type === "text" && part.text === marker)
    ),
    `message_send round-trips through the brain's Dexie (got ${read.status})`
  )
  return sessionId
}

/**
 * Mint the interactive-approval lease an `approval: interactive` command
 * needs, the way lib/tauri/admin-lease.ts does. When the host asks for consent
 * (REMOTE_CONSENT_REQUIRED, with a short code), answer it from the console
 * side — the loopback service principal — and ask again.
 */
async function issueAdminLease(operations, jwt) {
  let lease = await rpc("host_admin_lease_issue", { operations, ttlSeconds: 300 }, jwt)
  const refusal = JSON.stringify(lease.body ?? "")
  if (lease.status !== 200 && refusal.includes("REMOTE_CONSENT_REQUIRED")) {
    const code = /\(code\s+([A-Za-z0-9]+)\)/.exec(refusal)?.[1]
    check(Boolean(code), "the consent refusal carries an approval code")
    const token = (await composeExec(["cognia-server", "issue-service-token"])).trim()
    const answered = await containerRpcResponse(
      "host_consent_respond",
      { requestId: code, approve: true },
      token
    )
    check(
      answered.status === 200,
      `host_consent_respond approved the request (got ${answered.status})`
    )
    lease = await rpc("host_admin_lease_issue", { operations, ttlSeconds: 300 }, jwt)
  }
  check(
    lease.status === 200 && typeof lease.body?.token === "string",
    `host_admin_lease_issue → lease for ${operations.join(", ")} (got ${lease.status})`
  )
  return lease.body?.token
}

/** Create a session on the host via a HostState `session.create` action. */
async function createHostSession(jwt) {
  const manifest = await rpc("host_feature_manifest", {}, jwt)
  const scope = manifest.body?.hostStateScope
  check(
    typeof scope?.accountId === "string" && typeof scope?.runtimeTargetId === "string",
    "host_feature_manifest reports the HostState scope"
  )
  const status = await rpc("host_state_status", scope, jwt)
  check(
    status.status === 200 && typeof status.body?.hostId === "string",
    `host_state_status → 200 (got ${status.status})`
  )
  const adminLease = await issueAdminLease(["host_state_submit"], jwt)
  const sessionId = `smoke-session-${randomUUID()}`
  const actionId = randomUUID()
  const submit = await rpc(
    "host_state_submit",
    {
      ...scope,
      adminLease,
      actions: [
        {
          channel: sessionStateChannel(scope.runtimeTargetId, sessionId),
          ...scope,
          hostId: status.body.hostId,
          hostGeneration: status.body.hostGeneration,
          sessionId,
          clientId: "compose-smoke",
          clientSeq: 1,
          actionId,
          createdAt: Date.now(),
          action: { kind: "session.create", title: "Compose smoke" },
        },
      ],
    },
    jwt
  )
  const receipt = submit.body?.results?.[0]
  check(
    submit.status === 200 && receipt?.actionId === actionId && receipt?.outcome === "applied",
    `host_state_submit session.create applied (got ${submit.status}: ${JSON.stringify(submit.body)})`
  )
  return sessionId
}

function fullComposeSuite(env) {
  return env.COMPOSE_FILE?.includes("docker-compose.web-headless-e2e.yml")
}

function serverChatOptions(env) {
  if (!env.COGNIA_SMOKE_CHAT && !fullComposeSuite(env)) return undefined
  const options = {
    provider: "anthropic",
    toolSurface: "none",
    execution: { specVersion: 2, runtimeAdapter: "ai-sdk", route: { kind: "direct" } },
  }
  if (env.COGNIA_SMOKE_CHAT === "fixture") {
    const url = URL.parse(env.COGNIA_SMOKE_CHAT_FIXTURE_URL ?? "http://anthropic-fixture:4010")
    if (
      !url ||
      url.protocol !== "http:" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      (url.host !== "anthropic-fixture:4010" &&
        !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    ) {
      throw new Error("The chat fixture URL must be the Compose fixture or a loopback HTTP origin")
    }
    return {
      ...options,
      model: "claude-e2e",
      providerCredentials: { protocol: "anthropic", baseURL: url.origin },
    }
  }
  if (env.COGNIA_SMOKE_CHAT !== "real") throw new Error("COGNIA_SMOKE_CHAT must be fixture or real")
  const model = env.COGNIA_SMOKE_CHAT_MODEL?.trim()
  if (!model) throw new Error("Real chat requires COGNIA_SMOKE_CHAT_MODEL")
  return { ...options, model }
}

export async function chatTurn(auth, sessionId, env = process.env) {
  const options = serverChatOptions(env)
  if (!options) {
    skip("Set COGNIA_SMOKE_CHAT=fixture or real to exercise the sidecar chat turn")
    return
  }
  if (env.COGNIA_SMOKE_CHAT === "real") {
    const sources = await collectRpcItems("host_secret_list", {}, auth)
    if (!sources.some((row) => row.kind === "provider" && row.name === "anthropic"))
      throw new Error("Real chat requires an existing Host-sealed Anthropic credential")
  }
  const baseUrl = auth.baseUrl ?? SERVER_URL
  const { ticket, status } = await socketTicket({
    auth: { ...auth, baseUrl },
    fetchImpl: deviceFetch,
  })
  if (!ticket) throw new Error(`chat socket ticket failed (HTTP ${status})`)
  const channel = "claude://message"
  const stream = jsonSocket(
    "chat",
    `${baseUrl.replace(/^http/, "ws")}/ws/events?ticket=${encodeURIComponent(ticket)}`
  )
  const receive = async (deadline, phase) => {
    const remaining = deadline - Date.now()
    const message = remaining > 0 && (await stream.next(remaining))
    if (!message) throw new Error(`chat socket closed or timed out during ${phase}`)
    return message.type === "event_batch" ? message.frames : [message]
  }
  try {
    await stream.open()
    const readyBy = Date.now() + 10_000
    const ready = await receive(readyBy, "stream readiness")
    if (!ready.some((frame) => frame.type === "stream_ready"))
      throw new Error("chat stream is not ready")
    stream.send({ type: "subscribe", mode: "add", channels: [channel] })
    let subscribed
    while (!subscribed)
      subscribed = (await receive(readyBy, "subscription")).find(
        (frame) => frame.type === "subscribed"
      )
    if (!subscribed.channels?.includes(channel) || subscribed.rejected?.length)
      throw new Error("Host refused chat subscription")

    const messageId = randomUUID()
    const prompt = "Reply with the single word: pong"
    const deadline = Date.now() + 90_000
    const signal = AbortSignal.timeout(90_000)
    const sent = await rpc(
      "agent_send",
      { session_id: sessionId, message_id: messageId, prompt, options },
      auth,
      signal
    )
    if (sent.status !== 200)
      throw new Error(`agent_send failed (HTTP ${sent.status}, ${problemCode(sent.body)})`)
    let ended = false
    while (!ended) {
      for (const frame of await receive(deadline, "agent turn")) {
        const payload = frame.payload
        if (frame.type !== channel || payload?.sessionId !== sessionId) continue
        if (
          payload.type === "error" ||
          payload.interrupted ||
          payload.error ||
          payload.event?.is_error ||
          payload.result?.is_error
        )
          throw new Error(`chat turn failed (${problemCode(payload)})`)
        if (payload.type === "session_ended") ended = true
      }
    }
    const persistedBy = Math.min(deadline, Date.now() + 10_000)
    do {
      const rows = await collectRpcItems(
        "message_get_by_session",
        { session_id: sessionId },
        auth,
        rpc,
        signal
      )
      const user = rows.some(
        (m) => m.role === "user" && m.id === messageId && partsText(m.parts) === prompt
      )
      const assistant = rows.some((m) => {
        if (m.role !== "assistant") return false
        const text = partsText(m.parts).trim()
        return env.COGNIA_SMOKE_CHAT === "fixture"
          ? text === FIXTURE_REPLY
          : text.toLowerCase() === "pong"
      })
      if (user && assistant) {
        log(
          "  ok: the sidecar finished and the Host persisted the user's message and assistant reply"
        )
        return
      }
      await delay(200, undefined, { signal })
    } while (Date.now() < persistedBy)
    throw new Error("The Host did not persist the sent message and expected assistant reply")
  } finally {
    stream.close()
  }
}

async function externalAgentTurn() {
  // Service tokens are loopback-only → everything runs inside the container.
  const token = (await composeExec(["cognia-server", "issue-service-token"])).trim()
  check(token.split(".").length === 3, "issue-service-token printed a JWT")

  // With the T2 overlay (sandbox pool on) a headless host places every
  // external agent in a runner container (ADR-0224 A8), and the stub ships
  // only in the server image, so its lifecycle cannot run there. The policy
  // denial below is placement-independent and still runs.
  // `sandbox-pool` in host_capabilities is coarse (every headless host lists
  // it); whether the pool is ON is answered here, `sandbox_pool_disabled`
  // when it is off, as compose-runtime-environment.mjs reads it.
  const driver = await containerRpcResponse("environment_driver_status", {}, token)
  if (driver.status === 200 && typeof driver.body?.driver === "string") {
    skip("sandbox pool on (T2): external agents run in the runner image, which has no smoke stub")
  } else {
    await stubAgentLifecycle(token)
  }
  await spawnPolicyDenial(token)
}

async function stubAgentLifecycle(token) {
  const spawned = await containerRpc(
    "spawn_external_agent",
    {
      config: {
        id: "smoke-agent-1",
        command: "node",
        args: ["/opt/cognia/smoke/stub-acp-agent.mjs"],
      },
    },
    token
  )
  check(
    spawned === "smoke-agent-1",
    `spawn_external_agent admitted the stub (got ${JSON.stringify(spawned)})`
  )

  const status = await containerRpc(
    "get_external_agent_status",
    { agent_id: "smoke-agent-1" },
    token
  )
  check(status === "Running", `stub agent is Running (got ${JSON.stringify(status)})`)

  const sent = await containerRpc(
    "send_to_external_agent",
    { agent_id: "smoke-agent-1", message: "ping" },
    token
  )
  check(sent === null, "send_to_external_agent wrote to the stub's stdin")

  const killed = await containerRpc("kill_external_agent", { agent_id: "smoke-agent-1" }, token)
  check(killed === null, "kill_external_agent stopped the stub")
}

async function spawnPolicyDenial(token) {
  // Policy denial is audited + rejected: an arbitrary binary must not spawn.
  const denied = await containerRpc(
    "spawn_external_agent",
    { config: { id: "evil", command: "bash", args: ["-c", "id"] } },
    token
  )
  check(
    denied?.code === "remote_control_forbidden" || /denied by policy/.test(denied?.message ?? ""),
    `SpawnPolicy denies arbitrary binaries (got ${JSON.stringify(denied)})`
  )
}

async function webhookIngressShape() {
  // Webhook deliveries are metered on their own ingress bucket
  // (middleware::connector_ingress_rate_limit), so the pairing this run just
  // did from the same address must not have spent it: no 429 here.
  const res = await smokeFetch(`${SERVER_URL}/connectors/webhook/telegram/ghost`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })
  check(res.status === 404, `unregistered webhook adapter → 404 (got ${res.status})`)
  const body = await res.json().catch(() => null)
  check(body?.error === "adapter not registered", "webhook rejection shape is deterministic")
}

function encodeWebSocketFrame(opcode, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const mask = randomBytes(4)
  let header
  if (body.length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | body.length])
  } else if (body.length <= 0xffff) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(body.length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(body.length), 2)
  }
  const masked = Buffer.from(body)
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % mask.length]
  return Buffer.concat([header, mask, masked])
}

/** Minimal authenticated WebSocket client for the OneBot smoke stub. */
export function openOneBotStub(adapterId, bearer, openTimeoutMs = 10_000) {
  const url = new URL(`/connectors/ws/onebot/${encodeURIComponent(adapterId)}`, SERVER_URL)
  const client = url.protocol === "https:" ? https : http
  const key = randomBytes(16).toString("base64")
  let socket
  let buffer = Buffer.alloc(0)
  const inbox = socketInbox()
  const consume = () => {
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 0x0f
      const masked = (buffer[1] & 0x80) !== 0
      let length = buffer[1] & 0x7f
      let offset = 2
      if (length === 126) {
        if (buffer.length < 4) return
        length = buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (buffer.length < 10) return
        const wideLength = buffer.readBigUInt64BE(2)
        if (wideLength > BigInt(Number.MAX_SAFE_INTEGER)) fatal("OneBot frame is too large")
        length = Number(wideLength)
        offset = 10
      }
      const maskOffset = masked ? 4 : 0
      if (buffer.length < offset + maskOffset + length) return
      const mask = masked ? buffer.subarray(offset, offset + 4) : null
      offset += maskOffset
      const payload = Buffer.from(buffer.subarray(offset, offset + length))
      buffer = buffer.subarray(offset + length)
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
      if (opcode === 0x1) {
        try {
          inbox.push(JSON.parse(payload.toString("utf8")))
        } catch {
          // Ignore non-JSON text frames; OneBot actions are JSON objects.
        }
      } else if (opcode === 0x8) {
        inbox.close()
      } else if (opcode === 0x9) {
        socket.write(encodeWebSocketFrame(0xa, payload))
      }
    }
  }

  let timer
  const opened = new Promise((resolve, reject) => {
    const request = client.request(url, {
      method: "GET",
      rejectUnauthorized: false,
      headers: {
        Authorization: `Bearer ${bearer}`,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
      },
    })
    timer = setTimeout(() => request.destroy(new Error("OneBot upgrade timed out")), openTimeoutMs)
    request.once("upgrade", (_response, upgraded, head) => {
      socket = upgraded
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk])
        consume()
      })
      socket.once("error", inbox.close)
      socket.once("close", inbox.close)
      if (head.length) {
        buffer = Buffer.concat([buffer, head])
        consume()
      }
      resolve()
    })
    request.once("response", (response) => {
      response.destroy()
      reject(new Error(`OneBot WebSocket upgrade returned HTTP ${response.statusCode}`))
    })
    request.once("error", reject)
    request.end()
  }).finally(() => clearTimeout(timer))

  return {
    opened,
    send: (value) => socket.write(encodeWebSocketFrame(0x1, JSON.stringify(value))),
    next: (timeoutMs = 120_000) => inbox.next(timeoutMs),
    close: () => {
      inbox.close()
      if (socket && !socket.destroyed) {
        socket.end(encodeWebSocketFrame(0x8))
        socket.destroySoon()
      }
    },
  }
}

async function tierIm() {
  log("tier: im")
  const adapterId = process.env.COGNIA_SMOKE_ONEBOT_ADAPTER_ID
  const bearer = process.env.COGNIA_SMOKE_ONEBOT_BEARER
  if (!adapterId || !bearer || !process.env.ANTHROPIC_API_KEY) {
    fatal(
      "--tier im requires COGNIA_SMOKE_ONEBOT_ADAPTER_ID, " +
        "COGNIA_SMOKE_ONEBOT_BEARER, and ANTHROPIC_API_KEY"
    )
  }

  const token = (await composeExec(["cognia-server", "issue-service-token"])).trim()
  const registered = await containerRpc("connectors_list_adapters", {}, token)
  check(
    registered?.adapters?.some(
      (adapter) => adapter.adapter_id === adapterId && adapter.adapter_type === "onebot"
    ),
    `OneBot adapter ${adapterId} is running in the headless brain`
  )
  if (failures) return

  const stub = openOneBotStub(adapterId, bearer)
  let outbound = null
  try {
    await stub.opened
    stub.send({
      time: Math.floor(Date.now() / 1000),
      self_id: 10001,
      post_type: "message",
      message_type: "private",
      sub_type: "friend",
      message_id: Date.now(),
      user_id: 20002,
      message: [{ type: "text", data: { text: "Reply with the single word: pong" } }],
      raw_message: "Reply with the single word: pong",
      sender: { user_id: 20002, nickname: "compose-smoke" },
    })

    const deadline = Date.now() + 120_000
    while (Date.now() < deadline && !outbound) {
      const action = await stub.next(Math.max(1, deadline - Date.now()))
      if (!action) break
      if (action.action === "send_private_msg") outbound = action
      stub.send({
        status: "ok",
        retcode: 0,
        data:
          action.action === "get_login_info"
            ? { user_id: 10001, nickname: "cognia-smoke" }
            : action.action === "get_version_info"
              ? { app_name: "cognia-smoke", app_version: "1" }
              : { message_id: Date.now() },
        echo: action.echo,
      })
    }
  } finally {
    stub.close()
  }
  check(outbound?.params?.user_id === 20002, "OneBot reply targets the inbound private chat")
  check(
    JSON.stringify(outbound?.params?.message ?? "")
      .toLowerCase()
      .includes("pong"),
    "OneBot outbound action contains the brain's AI reply"
  )
}

/** DPoP device identity from tier 2, reused by tier 3's proxied-WS assertion. */
let tier2Auth = null

export async function tierServer(env = process.env) {
  serverChatOptions(env)
  log("tier: server")
  // Self-signed TLS on the published port — scoped to this process; the
  // trust anchor for real clients is the pinned fingerprint (Capacitor) or
  // Caddy (browsers, tier 3).
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"

  const health = await waitForServerHealthz()
  check(
    typeof health.fingerprint === "string" && health.fingerprint.length === 64,
    "healthz reports the TLS fingerprint"
  )
  check(health?.brain?.configured === true, "healthz reports a configured brain")
  const ready = await waitForBrainReady()
  check(ready.status === "ready", "host bootstrap and required runtimes are ready")
  const diagnostics = await waitForServerHealthz()
  check(typeof diagnostics.sidecar?.restart_count === "number", "healthz reports the sidecar block")
  await headlessContractGuards(diagnostics)

  const auth = await pairDevice()
  if (!auth) {
    fatal("pairing failed — cannot continue tier 2")
  }
  tier2Auth = auth
  const sessionId = await dataPlaneRoundtrip(auth)
  await chatTurn(auth, sessionId, env)
  await externalAgentTurn()
  await webhookIngressShape()
}

// ---------------------------------------------------------------------------
// Tier 3 — Caddy front door (ADR-0059 F2 / D7)
// ---------------------------------------------------------------------------

const CADDY_URL = process.env.COGNIA_CADDY_URL ?? "https://localhost"

/** Read the peer certificate the front door presents. */
async function peerCertificate(url) {
  const { hostname, port } = new URL(url)
  const tls = await import("node:tls")
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host: hostname,
        port: Number(port || 443),
        rejectUnauthorized: false,
        servername: hostname,
      },
      () => {
        const cert = socket.getPeerCertificate()
        socket.end()
        resolve(cert)
      }
    )
    socket.on("error", reject)
    socket.setTimeout(5000, () => {
      socket.destroy()
      reject(new Error("tls connect timeout"))
    })
  })
}

export async function probeShareDeployment(baseUrl, request = fetch) {
  const origin = new URL(baseUrl).origin
  const init = { redirect: "error", cache: "no-store" }
  const api = await request(origin + "/v1/share-capabilities", init)
  const limits = api.ok && (await api.json().catch(() => null))
  if (limits?.drafts !== true || limits?.claims !== true) {
    throw new Error("Share capabilities unavailable at " + origin)
  }
  const reader = await request(origin + "/share/view", init)
  if (
    !reader.ok ||
    !reader.headers.get("content-type")?.startsWith("text/html") ||
    !(await reader.text()).includes(`<meta name="cognia-share-api" content="${origin}"`)
  ) {
    throw new Error("Missing or mismatched public share reader at " + origin)
  }
}

async function tierTls() {
  log("tier: tls")
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"

  // 1. Caddy terminated with ITS OWN chain — not the self-signed
  //    cognia-companion cert (i.e. terminate-and-reproxy actually happened).
  //    With COGNIA_DOMAIN=localhost that is Caddy's internal CA; with a real
  //    domain it's the ACME chain.
  const cert = await peerCertificate(CADDY_URL)
  const issuer = cert?.issuer?.CN ?? cert?.issuer?.O ?? ""
  check(!!issuer, `front door presented a certificate (issuer ${JSON.stringify(issuer)})`)
  check(
    !/cognia-companion/i.test(String(cert?.subject?.CN ?? "")),
    "front door cert is NOT the backend's self-signed cert (re-terminated)"
  )

  // 2. Plain HTTPS through the proxy reaches the backend.
  const health = await smokeFetch(`${CADDY_URL}/healthz`)
  check(health.ok, `GET ${CADDY_URL}/healthz → 200 (got ${health.status})`)

  // 2b. The static export behind the same front door: missing files are real
  //     404s, hashed chunks are immutable, documents and RSC revalidate.
  for (const edge of await checkWebEdgeContract({ baseUrl: CADDY_URL })) {
    check(edge.ok, `static edge: ${edge.name} (${edge.detail})`)
  }
  await probeShareDeployment(CADDY_URL)
  log("  ok: public share reader and API use the Caddy origin")

  const authConfigResponse = await smokeFetch(`${CADDY_URL}/api/auth/config`)
  const authConfig = await authConfigResponse.json()
  const expectedSignalingUrl = `${CADDY_URL.replace(/^http/, "ws")}/signaling`
  check(authConfigResponse.ok, "Caddy exposes /api/auth/config")
  check(
    authConfig?.signaling?.url === expectedSignalingUrl,
    `auth config publishes the same-origin signaling URL (${expectedSignalingUrl})`
  )

  // 3. WebSocket upgrade proxies natively.
  if (!tier2Auth) {
    skip("no DPoP device identity from tier 2 — proxied WS upgrade not exercised")
    return
  }
  const ticketPath = "/api/auth/socket-ticket"
  const ticketResponse = await smokeFetch(`${CADDY_URL}${ticketPath}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tier2Auth.accessToken}`,
      DPoP: await deviceProof(tier2Auth.privateKey, tier2Auth.accessJti, "POST", ticketPath),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ channel: "events" }),
  })
  const { ticket } = await ticketResponse.json()
  check(ticketResponse.ok && typeof ticket === "string", "Caddy issued a single-use WS ticket")
  const wsUp = await new Promise((resolve) => {
    const ws = new WebSocket(
      `${CADDY_URL.replace(/^http/, "ws")}/ws/events?ticket=${encodeURIComponent(ticket)}`
    )
    const timer = setTimeout(() => {
      ws.close()
      resolve(false)
    }, 10_000)
    ws.addEventListener("open", () => {
      clearTimeout(timer)
      ws.close()
      resolve(true)
    })
    ws.addEventListener("error", () => {
      clearTimeout(timer)
      resolve(false)
    })
  })
  check(wsUp, "/ws/events upgrades through the Caddy proxy")

  // 4. The registered mobile role authenticates through Caddy and observes
  // the headless desktop role connected through the compose-internal URL.
  const signaling = jsonSocket("mobile-via-caddy", authConfig.signaling.url)
  try {
    await signaling.open()
    const challenge = await signaling.next()
    check(challenge?.kind === "challenge", "mobile signaling received a challenge through Caddy")
    signaling.send(await signalingSubscribe(tier2Auth.signalingRoom, "mobile", challenge.challenge))
    const subscribed = await signaling.next(10_000)
    check(subscribed?.kind === "subscribed", "mobile signaling authenticated through Caddy")
    let desktopConnected =
      subscribed?.peers?.some((peer) => peer?.proof?.role === "desktop") ?? false
    if (!desktopConnected) {
      const joined = await signaling.next(10_000)
      desktopConnected = joined?.kind === "peerJoined" && joined?.peer?.proof?.role === "desktop"
    }
    check(
      desktopConnected,
      "mobile signaling sees the headless desktop peer on the internal endpoint"
    )
  } finally {
    signaling.close()
  }
}

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Tier cloud: the account plane (ADR-0149 unified sign-in)
// ---------------------------------------------------------------------------

const CLOUD_SERVER_URL = process.env.COGNIA_CLOUD_SERVER_URL ?? "https://localhost:27894"
const COLLAB_URL = (process.env.COLLAB_URL ?? "http://localhost:8080").replace(/\/+$/, "")

async function cloudJson(url, init = {}) {
  const response = await smokeFetch(url, init)
  const text = await response.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  return { status: response.status, body }
}

/** A token for `subject`: the CI fixture mints one, a real Logto needs it pre-minted. */
async function cloudToken(role, subject, audience) {
  const preminted =
    process.env[role === "owner" ? "COGNIA_SMOKE_OWNER_TOKEN" : "COGNIA_SMOKE_MEMBER_TOKEN"]
  if (preminted) return preminted
  const mint = process.env.COGNIA_SMOKE_OIDC_E2E_TOKEN_URL
  if (!mint) return null
  const { status, body } = await cloudJson(mint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sub: subject, aud: audience, scope: "openid" }),
  })
  check(status === 200 && body?.access_token, `fixture mints a token for ${subject}`)
  return body?.access_token ?? null
}

async function cloudMemberships(token) {
  const { status, body } = await cloudJson(`${COLLAB_URL}/v1/account/memberships`, {
    headers: { authorization: `Bearer ${token}` },
  })
  check(status === 200 && Array.isArray(body?.memberships), "GET /v1/account/memberships answers")
  return body?.memberships ?? []
}

async function cloudGrant(token, orgId) {
  const { status, body } = await cloudJson(
    `${COLLAB_URL}/v1/orgs/${encodeURIComponent(orgId)}/grants`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: "{}",
    }
  )
  check(status === 200 && body?.grant, "POST /v1/orgs/{org}/grants exchanges the token for a grant")
  return body?.grant
}

async function tierCloud() {
  log("tier: cloud")
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"

  // 1. The gateway announces a deployment a browser can join.
  const config = await cloudJson(`${CLOUD_SERVER_URL}/api/auth/config`)
  check(config.status === 200, `GET ${CLOUD_SERVER_URL}/api/auth/config answers 200`)
  const auth = config.body ?? {}
  check(auth.deploymentMode === "multi-tenant", "deploymentMode is multi-tenant")
  check(typeof auth.oidc?.issuer === "string", "oidc.issuer is announced")
  check(typeof auth.oidc?.webClientId === "string", "oidc.webClientId is announced")
  check(
    typeof auth.oidc?.nativeClientId === "string",
    "oidc.nativeClientId is announced (desktop + phone)"
  )
  check(
    Array.isArray(auth.oidc?.socialProviders) && auth.oidc.socialProviders.length > 0,
    "at least one social provider is offered"
  )
  check(typeof auth.collaboration?.serviceUrl === "string", "collaboration.serviceUrl is announced")
  check(
    typeof auth.collaboration?.webOrigin === "string",
    "collaboration.webOrigin is announced (invitation links)"
  )
  const audience = auth.oidc?.audience

  // 2. The collaboration server is up.
  const health = await cloudJson(`${COLLAB_URL}/health`)
  check(health.status === 200, `GET ${COLLAB_URL}/health answers 200`)

  // 3. The account plane: claim once, then invite and accept.
  const ownerToken = await cloudToken("owner", "smoke-owner", audience)
  const memberToken = await cloudToken("member", "smoke-member", audience)
  if (!ownerToken || !memberToken) {
    skip(
      "no tokens: set COGNIA_SMOKE_OIDC_E2E_TOKEN_URL (fixture) or COGNIA_SMOKE_OWNER_TOKEN + COGNIA_SMOKE_MEMBER_TOKEN"
    )
    return
  }
  let owned = await cloudMemberships(ownerToken)
  if (owned.length === 0) {
    const credential = process.env.COGNIA_SMOKE_BOOTSTRAP_CREDENTIAL
    if (!credential) {
      skip("deployment unclaimed and COGNIA_SMOKE_BOOTSTRAP_CREDENTIAL unset: claim not exercised")
      return
    }
    const claimed = await cloudJson(`${COLLAB_URL}/v1/account/bootstrap`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({
        operationId: `smoke-${Date.now()}`,
        credential,
        orgName: "Smoke Org",
        displayName: "Smoke Owner",
      }),
    })
    check(
      claimed.status === 200 && /^org_/.test(claimed.body?.orgId ?? ""),
      "POST /v1/account/bootstrap claims the deployment"
    )
    owned = await cloudMemberships(ownerToken)
  } else {
    log("deployment already claimed: bootstrap skipped")
  }
  check(owned.length >= 1, "the owner holds a membership")
  const orgId = owned[0]?.orgId
  if (!orgId) return

  const grant = await cloudGrant(ownerToken, orgId)
  if (!grant) return
  const invited = await cloudJson(
    `${COLLAB_URL}/v1/orgs/${encodeURIComponent(orgId)}/invitations`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${grant}`, "content-type": "application/json" },
      body: JSON.stringify({ orgRole: "member", reason: "compose smoke" }),
    }
  )
  check(
    invited.status === 200 && typeof invited.body?.token === "string",
    "the owner mints an invitation"
  )
  if (typeof invited.body?.token !== "string") return

  const accepted = await cloudJson(`${COLLAB_URL}/v1/invitations/accept`, {
    method: "POST",
    headers: { authorization: `Bearer ${memberToken}`, "content-type": "application/json" },
    body: JSON.stringify({
      operationId: `smoke-accept-${Date.now()}`,
      token: invited.body.token,
      displayName: "Smoke Member",
    }),
  })
  check(
    accepted.status === 200 && accepted.body?.orgId === orgId,
    "a second person accepts the invitation into the same org"
  )
  const memberOf = await cloudMemberships(memberToken)
  check(
    memberOf.some((row) => row.orgId === orgId),
    "the member now holds a membership in that org"
  )
  check(
    memberOf.every((row) => row.userId !== owned[0].userId),
    "the member is a different person from the owner"
  )
}

// ---------------------------------------------------------------------------
// Tier: persons — two people of one org on one multi-tenant Host (P6f)
// ---------------------------------------------------------------------------

const PERSONS_SERVER_URL = (process.env.COGNIA_PERSONS_SERVER_URL ?? CLOUD_SERVER_URL).replace(
  /\/+$/,
  ""
)
const PERSONS_TOKEN_URL =
  process.env.COGNIA_SMOKE_OIDC_E2E_TOKEN_URL ?? "http://127.0.0.1:4020/e2e/token"
/** The canonical org every seeded person belongs to (cognia-collab-bootstrap --org-id). */
const PERSONS_ORG_ID = process.env.COGNIA_SMOKE_PERSONS_ORG_ID ?? "org_smoke-persons"
/** The Logto organization the fixture tokens name (--logto-organization-id). */
const PERSONS_LOGTO_ORG = process.env.COGNIA_SMOKE_PERSONS_LOGTO_ORG ?? "logto-smoke-persons"
/** `subject:userId` for exactly two people, as seeded (--identity-subject, --user-id). */
const PERSONS_PEOPLE =
  process.env.COGNIA_SMOKE_PERSONS ?? "smoke-ada:usr_smoke-ada,smoke-bob:usr_smoke-bob"
/**
 * Which of the two is a plain org member (the other is an owner), for the
 * org-administration checks (P6a, AC32). Defaults to the second subject.
 */
const PERSONS_MEMBER = process.env.COGNIA_SMOKE_PERSONS_MEMBER ?? ""
/**
 * `userId` of an org member seeded in the collaboration plane who never uses
 * the Host, for the check that the usage report lists everyone (P6 item 13).
 * Required by the full Compose suite and optional on other deployments.
 */
const PERSONS_UNUSED_MEMBER = process.env.COGNIA_SMOKE_PERSONS_UNUSED_MEMBER ?? ""
/**
 * The display name the Host's deployment profile gives the persons model, for
 * the check that it reaches the member's manifest. Required by the full
 * Compose suite and optional on other deployments.
 */
const PERSONS_MODEL_NAME = process.env.COGNIA_SMOKE_PERSONS_MODEL_NAME ?? ""

/**
 * Whether the Host runs member agents in a gVisor sandbox pool (P6e). Only a
 * Host with `runsc` and a conforming pool can; elsewhere the sandboxed agent
 * turn is refused. Set to `1` to require a successful agent turn.
 */
const PERSONS_SANDBOX = process.env.COGNIA_SMOKE_PERSONS_SANDBOX === "1"

export function parsePersons(spec, env = {}) {
  const people = spec
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [subject, userId, extra] = entry.split(":")
      if (!subject || !userId || extra !== undefined)
        throw new Error(`COGNIA_SMOKE_PERSONS entry "${entry}" is not subject:userId`)
      return { subject, userId }
    })
  if (people.length !== 2) throw new Error("COGNIA_SMOKE_PERSONS must name exactly two people")
  if (people[0].subject === people[1].subject || people[0].userId === people[1].userId)
    throw new Error("COGNIA_SMOKE_PERSONS requires distinct subjects and user IDs")
  if (fullComposeSuite(env)) {
    const unused = env.COGNIA_SMOKE_PERSONS_UNUSED_MEMBER?.trim()
    if (!unused) throw new Error("The Compose suite requires COGNIA_SMOKE_PERSONS_UNUSED_MEMBER")
    if (people.some(({ userId }) => userId === unused))
      throw new Error("The unused member must be distinct from both paired users")
    if (!env.COGNIA_SMOKE_PERSONS_MODEL_NAME?.trim())
      throw new Error("The Compose suite requires COGNIA_SMOKE_PERSONS_MODEL_NAME")
  }
  return people
}

export function personsExecPrefix(env = process.env) {
  if (env.COGNIA_SMOKE_PERSONS_EXEC?.trim())
    return env.COGNIA_SMOKE_PERSONS_EXEC.trim().split(/\s+/)
  return [
    "docker",
    "compose",
    ...(env.COMPOSE_FILE
      ? []
      : ["-f", "docker-compose.yml", "-f", "docker-compose.web-headless-e2e.yml"]),
    ...(env.COMPOSE_PROFILES
      ? []
      : ["server", "tls", "collab", "web-headless-e2e"].flatMap((profile) => [
          "--profile",
          profile,
        ])),
    "exec",
    "-T",
    "cognia-server-cloud",
  ]
}

/** The in-container `cognia-server` for the persons Host (operator side). */
async function personsExec(argv, input) {
  const [command, ...prefix] = personsExecPrefix()
  const env = { ...process.env }
  delete env.COGNIA_SMOKE_PERSONS_API_KEY
  const processResult = execFile(command, [...prefix, ...argv], {
    env,
    cwd: process.env.COGNIA_SMOKE_PERSONS_EXEC?.trim()
      ? undefined
      : path.join(REPO_ROOT, "deploy/compose"),
    timeout: 120_000,
    killSignal: "SIGKILL",
    maxBuffer: 4 * 1024 * 1024,
  })
  const inputStream = processResult.child.stdin
  try {
    const written = finished(inputStream)
    inputStream.end(input)
    const [{ stdout }] = await Promise.all([processResult, written])
    return JSON.parse(stdout)
  } catch (error) {
    throw new Error(`${argv.slice(0, 3).join(" ")} failed (${error.code ?? "invalid JSON"})`)
  }
}

export function orgOperator(operation, key) {
  return personsExec(["cognia-server", ...operation, "--org", PERSONS_ORG_ID], key)
}

/** Register one OIDC device for `person` and sign it in: a device auth for {@link rpc}. */
async function pairPerson(person, audience) {
  const minted = await cloudJson(PERSONS_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      sub: person.subject,
      aud: audience,
      organization_id: PERSONS_LOGTO_ORG,
      client_id: "native-headless-cloud",
      scope: "openid",
    }),
  })
  check(
    minted.status === 200 && minted.body?.access_token,
    `fixture mints a token for ${person.subject}`
  )
  if (!minted.body?.access_token) return null
  const keys = await newDeviceKeys()
  const deviceId = randomUUID()
  const registered = await registerDevice({
    baseUrl: PERSONS_SERVER_URL,
    tenantId: PERSONS_LOGTO_ORG,
    bearer: minted.body.access_token,
    deviceId,
    displayName: `smoke-${person.subject}`,
    keys,
    fetchImpl: deviceFetch,
  })
  check(
    registered.status === 200,
    registered.status === 200
      ? `${person.subject} registers an OIDC device`
      : `${person.subject} registers an OIDC device (got ${registered.status}: ${registered.body?.code ?? "registration failed"})`
  )
  if (registered.status !== 200) return null
  const credentials = {
    baseUrl: PERSONS_SERVER_URL,
    tenantId: PERSONS_LOGTO_ORG,
    deviceId,
    privateKey: keys.auth.privateKey,
    fetchImpl: deviceFetch,
  }
  const signedIn = await signInDevice(credentials)
  check(signedIn.status === 200, `${person.subject} signs the device in (got ${signedIn.status})`)
  if (!signedIn.auth) return null
  return {
    ...signedIn.auth,
    session: createDeviceSession({ ...credentials, auth: signedIn.auth }),
  }
}

/** HostState scope + status for a partition, with the manifest's partition marker. */
async function partitionHostState(person) {
  const manifest = await rpc("host_feature_manifest", {}, person.auth)
  const scope = manifest.body?.hostStateScope
  check(
    manifest.status === 200 && manifest.body?.personPartition === true,
    `${person.subject}: host_feature_manifest declares a person partition (got ${manifest.status}: ${manifest.body?.code ?? "manifest"})`
  )
  check(
    scope?.accountId === person.accountId,
    `${person.subject}: HostState scope is the person's own partition ${person.accountId} (got ${scope?.accountId})`
  )
  if (
    manifest.status !== 200 ||
    !manifest.body?.personPartition ||
    scope?.accountId !== person.accountId
  )
    return null
  const status = await rpc("host_state_status", scope, person.auth)
  check(
    status.status === 200 && typeof status.body?.hostId === "string",
    `${person.subject}: host_state_status → 200 (got ${status.status}: ${status.body?.code ?? "status"})`
  )
  return status.status === 200 && typeof status.body?.hostId === "string"
    ? { scope, status: status.body }
    : null
}

/** Submit actions WITHOUT an admin lease, as a partition client does. */
export async function submitPartition(
  person,
  state,
  actions,
  { request = rpc, outcome = "applied", signal } = {}
) {
  const submit = await request(
    "host_state_submit",
    { ...state.scope, actions },
    person.auth,
    signal
  )
  const results = submit.body?.results
  if (
    submit.status !== 200 ||
    !Array.isArray(results) ||
    results.length !== actions.length ||
    results.some(
      (result, i) => result?.actionId !== actions[i].actionId || result?.outcome !== outcome
    )
  )
    throw new Error(
      `${person.subject}: host_state_submit expected ${outcome} receipts (HTTP ${submit.status}, ${results?.[0]?.rejection?.code ?? "missing or conflicting receipt"})`
    )
  return results
}

function problemCode(body) {
  return typeof body?.code === "string" && /^[a-z0-9_.:-]{1,80}$/i.test(body.code)
    ? body.code
    : "invalid_response"
}

export async function collectRpcItems(
  command,
  args,
  auth,
  request = rpc,
  signal = AbortSignal.timeout(60_000)
) {
  const { collectPages, isPage } = await import("../../lib/tauri/companion-paging.ts")
  return collectPages(
    async (pageToken) => {
      const page = await request(
        command,
        pageToken === undefined ? args : { ...args, pageToken },
        auth,
        signal
      )
      if (page.status !== 200 || !isPage(page.body))
        throw new Error(
          `${command} returned no page (HTTP ${page.status}, ${problemCode(page.body)})`
        )
      return page.body
    },
    { requireComplete: true }
  )
}

async function sessionIds(person) {
  const sessions = await collectRpcItems("session_list", {}, person.auth)
  return new Set(sessions.map((row) => row.id))
}

export async function characterNames(person, request = rpc) {
  const { status, body } = await request(
    "sync_pull",
    { table: "characters", since: 0 },
    person.auth
  )
  if (status !== 200 || !Array.isArray(body?.rows) || body.has_more)
    throw new Error(`${person.subject}: incomplete character sync_pull (HTTP ${status})`)
  return body.rows.map((row) => row.name ?? row.data?.name)
}

const FIXTURE_REPLY = "[web-headless-e2e] deterministic assistant reply"

// The org model the persons tier talks to. Unset, it is the repo's Anthropic
// fixture (deterministic reply). Set, it is a real deployment the Host's
// provider profiles already carry, and a reply is any non-empty assistant text.
const PERSONS_MODEL = process.env.COGNIA_SMOKE_PERSONS_PROVIDER
  ? {
      provider: process.env.COGNIA_SMOKE_PERSONS_PROVIDER,
      model: process.env.COGNIA_SMOKE_PERSONS_MODEL ?? "",
      apiKey: process.env.COGNIA_SMOKE_PERSONS_API_KEY ?? "",
      real: true,
    }
  : { provider: "anthropic", model: "claude-e2e", apiKey: "", real: false }

/**
 * From submitting the message to observing its refusal, including Host queue
 * and polling time. A sandboxed agent first has to start.
 */
const PERSONS_REFUSAL_MAX_MS = 5_000
const PERSONS_AGENT_REFUSAL_MAX_MS = 45_000

/**
 * The member's usage once nothing of theirs is still in flight. A request the
 * gateway admitted before a new cap settles its reservation afterwards, so a
 * "before" read taken earlier counts tokens the capped turn never spent.
 */
export async function personsSettledUsage(owner, person, timeoutMs = 30_000, request = rpc) {
  const signal = AbortSignal.timeout(timeoutMs)
  for (;;) {
    const usage = await request("org_member_usage_get", {}, owner.auth, signal)
    const row = usage.body?.members?.find((member) => member.userId === person.userId)
    if (
      usage.status !== 200 ||
      !Number.isSafeInteger(row?.spentTokens) ||
      row.spentTokens < 0 ||
      !Number.isSafeInteger(row.reservedTokens) ||
      row.reservedTokens < 0
    )
      throw new Error(`org_member_usage_get has no valid member usage (HTTP ${usage.status})`)
    if (row.reservedTokens === 0) return row.spentTokens
    await delay(250, undefined, { signal })
  }
}

function personsOrgKey() {
  return PERSONS_MODEL.apiKey || `smoke-${PERSONS_MODEL.provider}-${randomUUID()}`
}

function assistantReply(message) {
  if (message?.role !== "assistant") return false
  const text = partsText(message.parts)
  return PERSONS_MODEL.real ? text.trim().length > 0 : text.includes(FIXTURE_REPLY)
}

function personsReplied(turn) {
  return turn.messages.some(assistantReply)
}

function noReply(turn) {
  return !turn.messages.some(
    (message) => message?.role === "assistant" && partsText(message.parts).trim()
  )
}

/**
 * One member turn in a fresh conversation. `modelPick`, when given, is sent
 * as a `session.model` intent between the create and the message, the way a
 * member's model menu switches a conversation on the Host.
 */
export async function personsTurn(person, seed, text, waitSeconds = 30, modelPick) {
  const sessionId = `smoke-chat-${person.subject}-${randomUUID()}`
  const [created] = await submitPartition(person, person.state, [
    hostStateAction(person.state.scope, person.state.status, sessionId, 1, {
      kind: "session.create",
      title: "Smoke chat",
      seed,
    }),
  ])
  check(
    created?.outcome === "applied",
    `${person.subject}: chat session created (got ${JSON.stringify(created)})`
  )
  if (modelPick) {
    const [picked] = await submitPartition(person, person.state, [
      hostStateAction(person.state.scope, person.state.status, sessionId, 2, {
        kind: "session.model",
        ...modelPick,
      }),
    ])
    check(
      picked?.outcome === "applied",
      `${person.subject}: session.model is applied (got ${JSON.stringify(picked)})`
    )
  }
  const enqueue = hostStateAction(
    person.state.scope,
    person.state.status,
    sessionId,
    modelPick ? 3 : 2,
    { kind: "message.enqueue", messageId: randomUUID(), text, attachments: [] },
    1
  )
  const startedAt = Date.now()
  const [enqueued] = await submitPartition(person, person.state, [enqueue])
  const enqueuedAt = Date.now()
  check(
    enqueued?.outcome === "applied",
    `${person.subject}: message.enqueue is accepted (got ${JSON.stringify(enqueued)})`
  )
  const { messages, fates, terminalAt } = await waitForTurns(
    person,
    sessionId,
    [enqueue],
    waitSeconds
  )
  return {
    sessionId,
    messages,
    ...fates[0],
    elapsedMs: terminalAt - startedAt,
    enqueueMs: enqueuedAt - startedAt,
    settlementMs: terminalAt - enqueuedAt,
  }
}

async function sessionSnapshot(person, channel, signal) {
  const read = await rpc(
    "host_state_snapshot",
    { ...person.state.scope, channel },
    person.auth,
    signal
  )
  if (read.status !== 200 || !read.body?.state)
    throw new Error(`${person.subject}: missing session snapshot (HTTP ${read.status})`)
  return read.body.state
}

async function duringFirstReply(person, sessionId, text, inspect) {
  const messageId = randomUUID()
  const fixture = !PERSONS_MODEL.real
  const signal = AbortSignal.timeout(fixture ? 35_000 : 60_000)
  const first = hostStateAction(
    person.state.scope,
    person.state.status,
    sessionId,
    2,
    {
      kind: "message.enqueue",
      messageId,
      text: fixture ? `${text} [e2e-hold:${messageId}]` : text,
      attachments: [],
    },
    1
  )
  const control = async (method) => {
    const res = await smokeFetch(`http://127.0.0.1:4010/e2e/person-reply/${messageId}`, {
      method,
      redirect: "error",
      signal: method === "DELETE" ? AbortSignal.timeout(3_000) : signal,
    })
    if (method === "GET" && res.status === 202) return false
    if (res.status !== 204) throw new Error(`reply fixture ${method} failed (HTTP ${res.status})`)
    return true
  }
  if (fixture) await control("PUT")
  try {
    await submitPartition(person, person.state, [first], { signal })
    if (fixture) {
      while (!(await control("GET"))) await delay(100, undefined, { signal })
    }
    let state = await sessionSnapshot(person, first.channel, signal)
    if (fixture) {
      while (!state.activeTurn && state.turn === "queued") {
        await delay(100, undefined, { signal })
        state = await sessionSnapshot(person, first.channel, signal)
      }
      if (
        state.turn !== "running" ||
        !state.activeTurn?.turnId ||
        state.queue?.length !== 0 ||
        !state.operations?.some(
          (op) => op.actionId === first.actionId && op.status === "acknowledged"
        )
      )
        throw new Error(
          `${person.subject}: first turn was not running while the provider withheld its reply`
        )
    }
    return [first, await inspect(state, first, signal)]
  } finally {
    if (fixture) await control("DELETE")
  }
}

/**
 * A conversation created with no title takes its first message's opening words
 * in the Host's channel, not only on its `sessions` row (plan §9b item 15).
 * Before, every replica wrote the channel's "New conversation" back over the
 * preview on each confirmed update.
 */
export async function personsFirstMessageTitle(person, seed) {
  const sessionId = `smoke-title-${person.subject}-${randomUUID()}`
  const [created] = await submitPartition(person, person.state, [
    hostStateAction(person.state.scope, person.state.status, sessionId, 1, {
      kind: "session.create",
      seed,
    }),
  ])
  check(
    created?.outcome === "applied",
    `${person.subject}: untitled session created (got ${JSON.stringify(created)})`
  )
  const text = "Explain   in one sentence why the sky looks blue at noon but red at sunset"
  const expected = text.replace(/\s+/g, " ").trim().slice(0, 40)
  const [enqueue] = await duringFirstReply(person, sessionId, text, (state) => {
    check(
      state.title === expected,
      `${person.subject}: the Host names an untitled conversation from its first message`
    )
  })
  const settled = await waitForTurns(person, sessionId, [enqueue], 60)
  check(
    personsReplied(settled) && settled.fates[0].turn === "completed",
    `${person.subject}: the untitled session persists the first assistant reply`
  )
  let titled
  const signal = AbortSignal.timeout(PERSONS_MODEL.real ? 60_000 : 15_000)
  try {
    for (;;) {
      titled = (await sessionSnapshot(person, enqueue.channel, signal)).title
      if (typeof titled === "string" && titled && titled !== expected) break
      await delay(500, undefined, { signal })
    }
  } catch (error) {
    if (!signal.aborted) throw error
    check(false, `${person.subject}: timed out waiting for the generated conversation title`)
    return
  }
  const typed = text.replace(/\s+/g, " ").trim().toLowerCase()
  check(
    typeof titled === "string" &&
      titled.trim().length > 0 &&
      titled !== expected &&
      !typed.startsWith(titled.trim().toLowerCase()) &&
      titled.length <= 48 &&
      (PERSONS_MODEL.real || titled === FIXTURE_REPLY),
    `${person.subject}: the org's model replaces the preview with the generated title`
  )
}

/**
 * Two messages sent back to back into one conversation, the second while the
 * first turn runs: what a member's device does now that the Host offers it no
 * steering. The Host queues the second and runs it when the first settles.
 */
export async function personsFollowUp(person, seed, waitSeconds = 60) {
  const sessionId = `smoke-follow-${person.subject}-${randomUUID()}`
  const [created] = await submitPartition(person, person.state, [
    hostStateAction(person.state.scope, person.state.status, sessionId, 1, {
      kind: "session.create",
      title: "Smoke follow-up",
      seed,
    }),
  ])
  check(
    created?.outcome === "applied",
    `${person.subject}: follow-up session created (got ${JSON.stringify(created)})`
  )
  const [first, second] = await duringFirstReply(
    person,
    sessionId,
    "first message: reply with one short sentence",
    async (running, first, signal) => {
      const second = hostStateAction(
        person.state.scope,
        person.state.status,
        sessionId,
        3,
        {
          kind: "message.enqueue",
          messageId: randomUUID(),
          text: "second message, sent while the first runs: reply with one short sentence",
          attachments: [],
        },
        running.revision
      )
      await submitPartition(person, person.state, [second], { signal })
      if (!PERSONS_MODEL.real) {
        const state = await sessionSnapshot(person, first.channel, signal)
        const queued = state.queue?.[0]
        if (
          state.turn !== "running" ||
          state.activeTurn?.turnId !== running.activeTurn.turnId ||
          state.queue?.length !== 1 ||
          queued?.actionId !== second.actionId ||
          queued.messageId !== second.action.messageId ||
          queued.text !== second.action.text
        )
          throw new Error(
            `${person.subject}: expected one queued follow-up behind the same active turn`
          )
        log(`${person.subject}: the follow-up is queued while the first reply is held`)
      }
      return second
    }
  )
  const actions = [first, second]
  const settled = await waitForTurns(person, sessionId, actions, waitSeconds)
  const { messages, fates } = settled
  const sent = messages.filter((message) => message.role === "user")
  const replies = messages.filter((message) => message.role === "assistant")
  if (
    sent.length !== actions.length ||
    !actions.every(
      ({ action }, i) => sent[i].id === action.messageId && partsText(sent[i].parts) === action.text
    ) ||
    replies.length !== actions.length ||
    !replies.every((message) =>
      PERSONS_MODEL.real
        ? assistantReply(message)
        : partsText(message.parts).trim() === FIXTURE_REPLY
    ) ||
    !fates.every(
      ({ operation, turn, queued }) =>
        operation?.status === "acknowledged" && turn === "completed" && !queued.length
    )
  )
    throw new Error(
      `${person.subject}: invalid follow-up transcript or receipts (sent ${sent.length}, replies ${replies.length})`
    )
  log(
    `${person.subject}: both turns acknowledged with exactly two stored user messages and replies`
  )
}

export async function waitForTurns(person, sessionId, actions, waitSeconds, request = rpc) {
  const signal = AbortSignal.timeout(waitSeconds * 1000)
  let progress = "waiting for a session snapshot"
  try {
    for (;;) {
      const snapshot = await request(
        "host_state_snapshot",
        {
          ...person.state.scope,
          channel: actions[0].channel,
        },
        person.auth,
        signal
      )
      const state = snapshot.body?.state
      if (
        snapshot.status !== 200 ||
        !Array.isArray(state?.operations) ||
        !Array.isArray(state.queue)
      )
        throw new Error(
          `${person.subject}: host_state_snapshot has no session state (HTTP ${snapshot.status})`
        )
      const queued = state.queue.map((item) => item.actionId)
      const fates = actions.map(({ actionId }) => ({
        operation: state.operations.find((item) => item.actionId === actionId),
        turn: state.turn,
        turnErrorCode: state.turnErrorCode,
        queued,
      }))
      progress = `${state.turn}, operations ${fates.map(({ operation }) => operation?.status ?? "missing").join(", ")}, queue ${queued.length}`
      const acknowledged = fates.every(({ operation }) => operation?.status === "acknowledged")
      const failed =
        (acknowledged && state.turn?.endsWith("-error")) ||
        fates.some(({ operation }) =>
          ["failed", "expired", "superseded"].includes(operation?.status)
        )
      const completed = state.turn === "completed" && !queued.length && acknowledged
      if (failed || completed) {
        const terminalAt = Date.now()
        const messages = await collectRpcItems(
          "message_get_by_session",
          { session_id: sessionId },
          person.auth,
          request,
          signal
        )
        if (failed || messages.filter(assistantReply).length >= actions.length)
          return { messages, fates, terminalAt }
      }
      await delay(200, undefined, { signal })
    }
  } catch (error) {
    if (!signal.aborted) throw error
    throw new Error(`${person.subject}: ${sessionId} timed out after ${waitSeconds}s (${progress})`)
  }
}

export async function cappedTurn(owner, person, turn, request = rpc, phase = "agent") {
  const setCap = async (monthlyTokens) => {
    const changed = await request(
      "org_member_usage_cap_set",
      { userId: person.userId, monthlyTokens },
      owner.auth
    )
    if (changed.status !== 200)
      throw new Error(`org_member_usage_cap_set failed (HTTP ${changed.status})`)
    const result = await request("org_member_usage_get", {}, owner.auth)
    const row = result.body?.members?.find(({ userId }) => userId === person.userId)
    const applied =
      monthlyTokens === "default"
        ? row?.capSource === "default"
        : row?.capSource === "override" && row.monthlyTokens === monthlyTokens
    if (result.status !== 200 || !applied)
      throw new Error(
        `org_member_usage_cap_set did not apply ${monthlyTokens} (HTTP ${result.status})`
      )
  }
  try {
    await setCap(1)
    const before = await personsSettledUsage(owner, person, 30_000, request)
    if (phase === "prompt") await setCap(before + 1)
    const overCap = await turn()
    const after = await personsSettledUsage(owner, person, 30_000, request)
    check(after === before, `${person.subject} spends nothing over the cap (${before} → ${after})`)
    const ticket = phase === "ticket"
    const refused = ticket
      ? overCap.turn === "idle" &&
        overCap.operation?.status === "failed" &&
        overCap.operation.errorCode === "member_usage_cap_reached"
      : overCap.turn === "fatal-error" &&
        overCap.operation?.status === "acknowledged" &&
        overCap.turnErrorCode === "member_usage_cap_reached"
    check(
      refused && overCap.queued.length === 0 && noReply(overCap),
      `${person.subject}'s ${phase} refusal leaves no reply or queued turn (${overCap.turn}, ${overCap.operation?.status}, ${overCap.operation?.errorCode ?? overCap.turnErrorCode})`
    )
    return overCap
  } finally {
    await setCap("default")
  }
}

function checkRefusalTime(person, phase, turn, limitMs) {
  const { elapsedMs, enqueueMs, settlementMs } = turn
  check(
    elapsedMs < limitMs,
    `${person.subject}'s ${phase} refusal arrives within ${limitMs} ms (${elapsedMs} ms total, ${enqueueMs} ms enqueue, ${settlementMs} ms to observe settlement)`
  )
}

async function personsChat(person, owner) {
  const seed = { provider: PERSONS_MODEL.provider, model: PERSONS_MODEL.model }
  const keyless = await personsTurn(person, seed, "hello without a key")
  check(
    keyless.operation?.status === "failed" &&
      keyless.operation.errorCode === "model_access_unavailable" &&
      noReply(keyless),
    `${person.subject}: a turn without an org key fails model_access_unavailable (got ${JSON.stringify(keyless.operation)})`
  )
  await storeOrgKey(PERSONS_MODEL.provider, personsOrgKey())
  const before = await personsSettledUsage(owner, person)
  const reply = await personsTurn(person, seed, "hello with the org key")
  check(personsReplied(reply), `${person.subject} gets a model reply through the org key`)
  check(
    reply.turn === "completed",
    `${person.subject}'s keyed turn settles completed (got ${reply.turn})`
  )
  check(
    reply.operation?.status === "acknowledged" && reply.queued.length === 0,
    `${person.subject}'s delivered message settles acknowledged and leaves the queue (got ${JSON.stringify(reply.operation)}, queue ${JSON.stringify(reply.queued)})`
  )
  const after = await personsSettledUsage(owner, person)
  check(after > before, `${person.subject}'s usage grows with the reply (${before} → ${after})`)
  // A model the org's deployment does not serve is no model access, not a
  // malformed request; picking a served one on the Host (`session.model`)
  // makes the same conversation's next turn run.
  const unserved = { provider: PERSONS_MODEL.provider, model: "smoke-unserved-model" }
  const refusedModel = await personsTurn(person, unserved, "hello on a model the org lacks")
  check(
    refusedModel.operation?.status === "failed" &&
      refusedModel.operation.errorCode === "model_access_unavailable" &&
      noReply(refusedModel),
    `${person.subject}: an unserved model fails model_access_unavailable (got ${JSON.stringify(refusedModel.operation)})`
  )
  const switched = await personsTurn(person, unserved, "hello after picking a served model", 30, {
    provider: PERSONS_MODEL.provider,
    model: PERSONS_MODEL.model,
  })
  check(
    personsReplied(switched) && switched.turn === "completed",
    `${person.subject}'s turn runs on the model picked through session.model (got ${switched.turn}, ${JSON.stringify(switched.operation)})`
  )
  await personsFirstMessageTitle(person, seed)
  await personsFollowUp(person, seed)
  // The usage panel names people: the Host asks the org's collaboration plane.
  const named = await rpc("org_member_usage_get", {}, owner.auth)
  const namedRow = (named.body?.members ?? []).find((member) => member.userId === person.userId)
  check(
    named.status === 200 &&
      typeof namedRow?.displayName === "string" &&
      namedRow.displayName.trim().length > 0,
    `${owner.subject} (owner): the usage report names ${person.subject} (got ${named.status}: ${JSON.stringify(namedRow)})`
  )
  // It lists the whole org, from the same plane answer, not only people who
  // already used the Host: the owner can cap someone before their first turn.
  check(
    named.body?.membersIncomplete === undefined &&
      [owner, person].every((who) =>
        (named.body?.members ?? []).some((member) => member.userId === who.userId)
      ),
    `${owner.subject} (owner): the usage report lists every member it was asked for (got ${JSON.stringify(named.body?.members?.map((member) => member.userId))}, incomplete ${named.body?.membersIncomplete})`
  )
  if (PERSONS_UNUSED_MEMBER) {
    const unused = (named.body?.members ?? []).find(
      (member) => member.userId === PERSONS_UNUSED_MEMBER
    )
    check(
      unused?.spentTokens === 0 &&
        typeof unused.displayName === "string" &&
        unused.displayName.trim().length > 0,
      `${owner.subject} (owner): the usage report names ${PERSONS_UNUSED_MEMBER}, who never used the Host (got ${JSON.stringify(unused)})`
    )
  } else {
    skip(
      "usage report lists a member who never used the Host (COGNIA_SMOKE_PERSONS_UNUSED_MEMBER unset)"
    )
  }
  for (const phase of ["ticket", "prompt"]) {
    const overCap = await cappedTurn(
      owner,
      person,
      () => personsTurn(person, seed, "This prompt needs more than a single token."),
      rpc,
      phase
    )
    checkRefusalTime(person, phase, overCap, PERSONS_REFUSAL_MAX_MS)
  }
}

/**
 * Watch one person's `/ws/events` for `transcript://live`, which a client
 * must ask for by name, and keep every frame until `stop()`. `closed` names a
 * close the smoke did not ask for: the Host dropping the socket mid-turn
 * (a lagged subscriber is closed, and live frames are never replayed).
 */
export async function personsLiveWatch(person) {
  const auth = person.auth.session ? await person.auth.session.auth() : person.auth
  const { status, ticket } = await socketTicket({ auth, fetchImpl: deviceFetch })
  if (!ticket) throw new Error(`${person.subject}: no event socket ticket (HTTP ${status})`)
  const channel = "transcript://live"
  const ws = new WebSocket(
    `${auth.baseUrl.replace(/^http/, "ws")}/ws/events?ticket=${encodeURIComponent(ticket)}`
  )
  const watch = {
    frames: [],
    closed: null,
    stopped: false,
    stop() {
      watch.stopped = true
      ws.close()
    },
  }
  let timer
  try {
    await new Promise((resolve, reject) => {
      const fail = (reason) => {
        if (watch.stopped) return
        watch.closed = reason
        reject(new Error(`${person.subject}: ${reason}`))
      }
      timer = setTimeout(() => fail("transcript subscribe timed out"), 10_000)
      ws.addEventListener("close", () => fail("transcript socket closed"))
      ws.addEventListener("error", () => fail("transcript socket failed"))
      ws.addEventListener("message", (event) => {
        try {
          const message = JSON.parse(String(event.data))
          for (const frame of message.type === "event_batch" ? message.frames : [message]) {
            if (frame.type === "stream_ready") {
              ws.send(JSON.stringify({ type: "subscribe", mode: "add", channels: [channel] }))
            } else if (frame.type === "subscribed") {
              if (!frame.channels?.includes(channel) || frame.rejected?.length)
                fail("transcript subscribe refused")
              else resolve()
            } else if (frame.type === channel) watch.frames.push(frame.payload)
          }
        } catch {
          fail("invalid transcript event")
        }
      })
    })
    return watch
  } catch (error) {
    watch.stop()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/** The text of a reply's parts, as a reader sees it. */
function partsText(parts) {
  return (parts ?? [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
}

export async function memberAgentChoices(
  person,
  seed,
  spent,
  { request = rpc, operator = orgOperator, send = personsTurn } = {}
) {
  const manifest = await request("host_feature_manifest", {}, person.auth)
  const facts = manifest.body?.personAgents
  if (manifest.status !== 200 || !["none", "sandboxed"].includes(facts?.execution))
    throw new Error(
      `${person.subject}: host_feature_manifest omitted member agent availability (HTTP ${manifest.status})`
    )
  const claude = facts.allowedAgents?.find((agent) => agent.runtimeId === PERSONS_AGENT)
  check(
    claude?.available === true &&
      facts.defaultAgent === null &&
      claude.providers.includes(seed.provider) &&
      facts.models?.[seed.provider]?.includes(seed.model) &&
      facts.usage?.spentTokens >= spent,
    `${person.subject}'s manifest lists their allowed agent, org model and current usage`
  )
  const keyed = (await operator(["org-credentials", "list"])).map((entry) => entry.provider)
  check(
    !JSON.stringify(facts).includes("usr_") &&
      (claude?.providers ?? []).every((provider) => provider in (facts.models ?? {})) &&
      Object.keys(facts.models ?? {}).every((provider) => keyed.includes(provider)),
    `${person.subject}'s manifest names nobody else and no provider the org holds no key for`
  )
  check(
    (!PERSONS_MODEL_NAME ||
      facts.modelNames?.[seed.provider]?.[seed.model] === PERSONS_MODEL_NAME) &&
      Object.entries(facts.modelNames ?? {}).every(([provider, names]) =>
        Object.keys(names).every((id) => facts.models?.[provider]?.includes(id))
      ),
    `${person.subject}'s manifest names only models served by this org`
  )
  const refused = async (agentRuntimeId, code) => {
    const turn = await send(person, { ...seed, agentRuntimeId }, "hello from an unavailable agent")
    check(
      turn.operation?.status === "failed" && turn.operation.errorCode === code && noReply(turn),
      `${person.subject}: ${agentRuntimeId} is refused ${code} (got ${turn.operation?.errorCode})`
    )
  }
  await refused("codex-acp", "org_agent_not_allowed")
  if (facts.execution === "none") await refused(PERSONS_AGENT, "execution_isolation_unavailable")
  return facts.execution
}

/**
 * A member's sandboxed agent turn (P6e, AC35-AC37): the session names an
 * allowed bundled agent (or takes the org default), the Host runs it in gVisor
 * in the member's personal workspace, and its model calls go through the org
 * key to the fixture (or the real org model). An agent the org does not allow never runs.
 */
async function personsAgent(person, owner, seed) {
  const before = await personsSettledUsage(owner, person)
  const execution = await memberAgentChoices(person, seed, before)
  if (!PERSONS_SANDBOX) {
    if (execution === "sandboxed")
      skip("set COGNIA_SMOKE_PERSONS_SANDBOX=1 to execute sandboxed agents")
    return
  }
  if (execution !== "sandboxed") throw new Error("the requested agent sandbox is unavailable")
  // The reply reaches the member's devices live while it is written, and
  // nobody else's (`transcript://live`).
  const live = await personsLiveWatch(person)
  let witness, named
  try {
    witness = await personsLiveWatch(owner)
    named = await personsTurn(
      person,
      { ...seed, agentRuntimeId: PERSONS_AGENT },
      "hello from a member agent",
      180
    )
    check(
      personsReplied(named) &&
        named.turn === "completed" &&
        named.operation?.status === "acknowledged",
      `${person.subject}'s ${PERSONS_AGENT} turn replies and settles (turn ${named.turn}, op ${named.operation?.status})`
    )
    const deadline = Date.now() + 3000
    while (
      Date.now() < deadline &&
      !live.closed &&
      !witness.closed &&
      !live.frames.some((frame) => frame.sessionId === named.sessionId && frame.state === "settled")
    )
      await delay(25)
  } finally {
    live.stop()
    witness?.stop()
  }
  const frames = live.frames.filter((frame) => frame.sessionId === named.sessionId)
  const settled = frames.find((frame) => frame.state === "settled")
  const kept = (Array.isArray(named.messages) ? named.messages : []).find(
    (message) => message?.id === settled?.messageId
  )
  check(
    !live.closed &&
      frames.length >= 2 &&
      frames[0].keyframe === true &&
      frames[0].state === "streaming" &&
      frames.every((frame, index) => index === 0 || frame.seq > frames[index - 1].seq) &&
      settled?.keyframe === true,
    `${person.subject}'s agent reply streams to their device as live frames (got ${frames
      .map((frame) => `${frame.seq}:${frame.state}${frame.keyframe ? "*" : ""}`)
      .join(" ")}${live.closed ? `; the Host closed the socket mid-turn: ${live.closed}` : ""})`
  )
  check(
    Boolean(settled) &&
      partsText(settled.parts).length > 0 &&
      partsText(settled.parts) === partsText(kept?.parts),
    `${person.subject}'s final live frame is the reply the Host kept`
  )
  check(
    !witness.closed && witness.frames.every((frame) => frame.sessionId !== named.sessionId),
    `${owner.subject}'s socket remains connected and receives none of ${person.subject}'s live frames`
  )
  const after = await personsSettledUsage(owner, person)
  check(after > before, `${person.subject}'s agent usage is charged to them (${before} → ${after})`)
  const usage = await rpc("host_feature_manifest", {}, person.auth)
  check(
    usage.status === 200 && usage.body?.personAgents?.usage?.spentTokens >= after,
    `${person.subject}'s manifest accounts for their agent turn`
  )
  const withDefault = await orgOperator(agentPolicyCommand(true))
  check(withDefault.defaultAgent === PERSONS_AGENT, "operator makes claude-agent-acp the default")
  try {
    const byDefault = await personsTurn(person, seed, "hello from the default agent", 180)
    check(
      personsReplied(byDefault) && byDefault.turn === "completed",
      `a session without an agent runs the org default (turn ${byDefault.turn}, op ${JSON.stringify(byDefault.operation)})`
    )
  } finally {
    await orgOperator(agentPolicyCommand(false))
  }
  // Over the cap, the agent's own SDK must not retry the gateway's refusal,
  // and the member's devices learn why the turn ended.
  const overCap = await cappedTurn(owner, person, () =>
    personsTurn(
      person,
      { ...seed, agentRuntimeId: PERSONS_AGENT },
      "hello from an agent over the cap",
      180
    )
  )
  checkRefusalTime(person, "agent", overCap, PERSONS_AGENT_REFUSAL_MAX_MS)
}

const PERSONS_AGENT = "claude-agent-acp"
const agentPolicyCommand = (withDefault) => [
  "org-agents",
  "set",
  "--allow",
  PERSONS_AGENT,
  ...(withDefault ? ["--default", PERSONS_AGENT] : []),
]

async function storeOrgKey(provider, input, operator = orgOperator) {
  const stored = await operator(["org-credentials", "set", "--provider", provider], input)
  check(
    stored?.provider === provider &&
      stored.setBy === "operator" &&
      typeof stored.fingerprint === "string" &&
      Boolean(stored.fingerprint) &&
      !JSON.stringify(stored).includes(input),
    `operator stores ${provider} credentials and receives metadata without the key`
  )
  return stored
}

export async function verifyPersonsAdministration(
  owner,
  member,
  request = rpc,
  operator = orgOperator
) {
  const denied = (result) => result.status === 403 && result.body?.code === "host_surface_forbidden"
  for (const device of [owner, member]) {
    const key = `smoke-refused-${randomUUID()}`
    for (const [name, args] of [
      ["org_model_credential_list", {}],
      ["org_model_credential_set", { provider: "openai", apiKey: key }],
      ["org_model_credential_delete", { provider: "openai" }],
      ["org_agent_policy_get", {}],
      ["org_agent_policy_set", { allowedAgents: [PERSONS_AGENT], defaultAgent: PERSONS_AGENT }],
    ]) {
      const refused = await request(name, args, device.auth)
      check(
        denied(refused) && !JSON.stringify(refused.body ?? {}).includes(key),
        `${device.subject}: operator-only ${name} is refused without echoing the key (got ${refused.status})`
      )
    }
  }
  const selected = await request("org_member_usage_get", { orgId: "org_someone-else" }, owner.auth)
  check(denied(selected), `a device cannot select another org (got ${selected.status})`)
  for (const [name, args] of [
    ["org_member_usage_get", {}],
    ["org_usage_cap_set", { defaultMonthlyTokens: null }],
    ["org_member_usage_cap_set", { userId: member.userId, monthlyTokens: 1 }],
  ]) {
    const refused = await request(name, args, member.auth)
    check(denied(refused), `${member.subject} (member): ${name} is refused (got ${refused.status})`)
  }

  const listedKeys = await operator(["org-credentials", "list"])
  if (!Array.isArray(listedKeys)) throw new Error("Missing org credential list")
  const smokeKey = `smoke-org-key-${randomUUID()}`
  const stored = await storeOrgKey("openai", smokeKey, operator)
  try {
    const relisted = await operator(["org-credentials", "list"])
    check(
      relisted.some((row) => row.provider === "openai" && row.fingerprint === stored.fingerprint) &&
        relisted.every((row) => !("apiKey" in row) && !("value" in row)) &&
        !JSON.stringify(relisted).includes(smokeKey),
      "org credential rows carry metadata only"
    )
    const policy = await operator(agentPolicyCommand(true))
    const bundled = policy?.bundledAgents ?? []
    check(
      policy?.updatedBy === "operator" &&
        policy.defaultAgent === PERSONS_AGENT &&
        bundled.some((agent) => agent.runtimeId === PERSONS_AGENT && agent.available === true) &&
        bundled.some((agent) => agent.runtimeId === "codex-acp"),
      "operator sets the default agent and the org key makes it available"
    )
  } finally {
    await operator(["org-credentials", "delete", "--provider", "openai"])
  }
  const remaining = await operator(["org-credentials", "list"])
  const afterRemove = await operator(["org-agents", "get"])
  check(
    !remaining.some((row) => row.provider === "openai") &&
      afterRemove?.allowedAgents?.some(
        (agent) => agent.runtimeId === PERSONS_AGENT && agent.available === remaining.length > 0
      ),
    "removing the key updates the allowed agent's availability"
  )
  const cleared = await operator(agentPolicyCommand(false))
  check(cleared?.defaultAgent === null, "operator clears the default for tool-less chat")

  const capSet = await request("org_usage_cap_set", { defaultMonthlyTokens: 1_000_000 }, owner.auth)
  try {
    const usage = await request("org_member_usage_get", {}, owner.auth)
    check(
      capSet.status === 200 &&
        usage.status === 200 &&
        usage.body?.defaultMonthlyTokens === 1_000_000 &&
        Array.isArray(usage.body.members),
      `${owner.subject} (owner): default cap reads back (got ${capSet.status}/${usage.status})`
    )
  } finally {
    const capCleared = await request(
      "org_usage_cap_set",
      { defaultMonthlyTokens: null },
      owner.auth
    )
    const usage = await request("org_member_usage_get", {}, owner.auth)
    check(
      capCleared.status === 200 &&
        usage.status === 200 &&
        usage.body?.defaultMonthlyTokens === null,
      "the default cap returns to unlimited"
    )
  }
}

async function tierPersons() {
  log("tier: persons")
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
  const config = await cloudJson(`${PERSONS_SERVER_URL}/api/auth/config`)
  check(
    config.status === 200 && config.body?.deploymentMode === "multi-tenant",
    `${PERSONS_SERVER_URL} is a multi-tenant Host (got ${config.status}: ${config.body?.deploymentMode})`
  )
  const audience = config.body?.oidc?.audience
  if (typeof audience !== "string") {
    check(false, "the Host announces its OIDC audience")
    return
  }
  const people = parsePersons(PERSONS_PEOPLE, process.env).map((person) => ({
    ...person,
    accountId: partitionAccountId(PERSONS_ORG_ID, person.userId),
  }))
  const member = PERSONS_MEMBER
    ? people.find((person) => person.subject === PERSONS_MEMBER)
    : people[1]
  if (!member) throw new Error("COGNIA_SMOKE_PERSONS_MEMBER must be one of the two subjects")
  const owner = people.find((person) => person !== member)
  for (const person of people) person.auth = await pairPerson(person, audience)
  if (people.some((person) => !person.auth)) return
  const [ada, bob] = people

  // 1. Each person's HostState is their own partition, and accepts data
  //    intents with no Host admin lease (P5d, AC29).
  for (const person of people) {
    person.state = await partitionHostState(person)
    if (!person.state) return
    person.sessionId = `smoke-${person.subject}-${randomUUID()}`
    const [created] = await submitPartition(person, person.state, [
      hostStateAction(person.state.scope, person.state.status, person.sessionId, 1, {
        kind: "session.create",
        title: `Smoke ${person.subject}`,
      }),
    ])
    check(
      created?.outcome === "applied",
      `${person.subject}: session.create applied (got ${JSON.stringify(created)})`
    )
  }
  const [renamed] = await submitPartition(ada, ada.state, [
    hostStateAction(
      ada.state.scope,
      ada.state.status,
      ada.sessionId,
      2,
      { kind: "session.rename", title: "Smoke Ada renamed" },
      1
    ),
  ])
  check(
    renamed?.outcome === "applied",
    `ada: session.rename applied (got ${JSON.stringify(renamed)})`
  )

  // 2. Isolation (AC25): neither person sees the other's sessions or rows.
  const adaSessions = await sessionIds(ada)
  const bobSessions = await sessionIds(bob)
  check(adaSessions.has(ada.sessionId), "ada's session_list has her conversation")
  check(bobSessions.has(bob.sessionId), "bob's session_list has his conversation")
  check(
    !adaSessions.has(bob.sessionId) && !bobSessions.has(ada.sessionId),
    "neither session_list shows the other person's conversation"
  )
  const marker = `ADA-SMOKE-${randomUUID().slice(0, 8)}`
  const upsert = await rpc(
    "character_upsert",
    { draft: { name: marker, description: "ada only" } },
    ada.auth
  )
  check(upsert.status === 200, `ada: character_upsert → 200 (got ${upsert.status})`)
  check((await characterNames(ada)).includes(marker), "ada's sync_pull returns her character")
  check(
    !(await characterNames(bob)).includes(marker),
    "bob's sync_pull does not return ada's character"
  )

  // Workspace intents stay dormant. The fixture must advertise member chat.
  const manifest = await rpc("host_feature_manifest", {}, ada.auth)
  const toolLessChat = (manifest.body?.operations ?? []).some(
    (operation) => operation.feature === "claude.tool-less-chat" && operation.healthy === true
  )
  const refused = await submitPartition(
    ada,
    ada.state,
    [
      ...(toolLessChat
        ? []
        : [
            hostStateAction(ada.state.scope, ada.state.status, ada.sessionId, 3, {
              kind: "message.enqueue",
              messageId: randomUUID(),
              text: "hello",
              attachments: [],
            }),
          ]),
      hostStateAction(ada.state.scope, ada.state.status, ada.sessionId, 4, {
        kind: "session.workspace",
        projectId: "smoke-project",
      }),
    ],
    { outcome: "rejected" }
  )
  if (!toolLessChat) {
    check(
      refused[0].outcome === "rejected" &&
        refused[0].rejection?.code === "execution_isolation_unavailable",
      `message.enqueue is refused execution_isolation_unavailable (got ${JSON.stringify(refused[0])})`
    )
  }
  check(
    refused.at(-1).outcome === "rejected" &&
      refused.at(-1).rejection?.code === "workspace_unavailable",
    `session.workspace is refused workspace_unavailable (got ${JSON.stringify(refused.at(-1))})`
  )
  const pet = await rpc(
    "pet_chat_send",
    { text: "hi", locale: "en", idempotencyKey: randomUUID() },
    bob.auth
  )
  check(
    pet.status === 404 && pet.body?.code === "unknown_command",
    `retired pet_chat_send is absent from the device contract (got ${pet.status})`
  )

  await verifyPersonsAdministration(owner, member)
  if (toolLessChat) {
    const clearKey = () =>
      orgOperator(["org-credentials", "delete", "--provider", PERSONS_MODEL.provider])
    await clearKey()
    try {
      await personsChat(member, owner)
      await personsAgent(member, owner, {
        provider: PERSONS_MODEL.provider,
        model: PERSONS_MODEL.model,
      })
    } finally {
      await clearKey()
    }
  } else check(false, "the persons Host must advertise tool-less member chat")

  // 5. The operator sees one partition per person, then purges bob (AC27):
  //    his next request starts an empty partition and ada keeps hers.
  let listed = null
  try {
    listed = await personsExec(["cognia-server", "persons", "list"])
  } catch (error) {
    check(false, `cognia-server persons list answers JSON (${error.message})`)
  }
  const listedIds = new Set((listed?.persons ?? []).map((row) => row.accountId))
  check(
    people.every((person) => listedIds.has(person.accountId)),
    `persons list shows both partitions (got ${[...listedIds].join(", ")})`
  )
  try {
    const removed = await personsExec([
      "cognia-server",
      "persons",
      "purge",
      "--org",
      PERSONS_ORG_ID,
      "--user",
      bob.userId,
    ])
    check(
      removed?.purged === true && removed.accountId === bob.accountId,
      "cognia-server persons purge removes bob's partition"
    )
  } catch (error) {
    check(false, `cognia-server persons purge removes bob's partition (${error.message})`)
  }
  check((await sessionIds(bob)).size === 0, "after purge bob rejoins an empty partition")
  check((await sessionIds(ada)).has(ada.sessionId), "after bob's purge ada's partition is intact")
}

async function main() {
  const tier = parseTier()
  if (tier === "cloud" || tier === "persons") {
    await (tier === "cloud" ? tierCloud() : tierPersons())
    if (failures > 0) fatal(`${failures} check(s) failed`)
    log("OK — all checks passed")
    return
  }
  await tierServices()
  if (tier === "server" || tier === "tls" || tier === "im") await tierServer()
  if (tier === "tls") await tierTls()
  if (tier === "im") await tierIm()

  if (failures > 0) fatal(`${failures} check(s) failed`)
  log("OK — all checks passed")
}

/**
 * The pairing and RPC helpers, for smokes that drive the same server tier
 * (`compose-runtime-environment.mjs`). A check that fails inside one of them
 * is counted here; {@link smokeFailureCount} lets the importer include it.
 */
export {
  composeExec,
  containerRpc,
  containerRpcResponse,
  deviceProof,
  hostStateAction,
  pairDevice,
  pairPerson,
  partitionAccountId,
  rpc,
  SERVER_URL,
  signalingRelay,
  waitForServerHealthz,
}

export function smokeFailureCount() {
  return failures
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error("[smoke] FAIL (uncaught):", err)
    process.exit(1)
  })
}
