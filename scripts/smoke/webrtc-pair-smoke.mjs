#!/usr/bin/env node
/**
 * Real-pair WebRTC smoke (`pnpm webrtc:pair`). ADR-0021.
 *
 * The unit tests mock `RTCPeerConnection`; the relay smoke in
 * cognia-labs/cognia-services only exercises the signaling SERVER's transport
 * layer. Neither opens a real DataChannel.
 * This driver does: it stands up the full triangle and runs the SDP/ICE/DTLS/
 * SCTP handshake for real, across the TS↔Rust language boundary.
 *
 *   ┌─────────────────────┐   real WSS    ┌──────────────────────┐
 *   │  Chromium (offerer) │◄─────────────►│ cognia-signaling-    │
 *   │  real TransportRtc  │   relay only  │ server (real)        │
 *   │  real RTCPeerConn.  │               └──────────┬───────────┘
 *   └──────────┬──────────┘                          │ real WSS
 *              │  real DTLS/SCTP DataChannel          │
 *              └─────────────────────────────────────┘
 *                          ▲
 *              ┌───────────┴────────────┐
 *              │ cognia-webrtc-peer     │  real webrtc-rs answerer
 *              │ (real signaling client,│  + real envelope sign/verify
 *              │  peer, dispatch)       │  + real EventBus bridge
 *              └────────────────────────┘
 *
 * Scenarios (each on real transport):
 *   P1  cold start, desktop already in room     → open, host candidate
 *   P2  cold-start RACE, mobile subscribes first → completes when desktop joins
 *       (regression guard for ADR-0021 F1 — pre-fix this would 8s-timeout)
 *   P3  RPC round-trip                          → structured response frame
 *   P4  event delivery                          → subscribe() fires, seq mono
 *   P5  mid-session disconnect                  → open→reconnecting→open
 *   P6  reconnectNow() during negotiation       → "busy", not a false "started"
 *       (regression guard for ADR-0021 F3)
 *   P7  graceful close                          → rtc:close observed
 *
 * Requires the E2E static export (`pnpm test:e2e:build`) so the browser bundle
 * carries the `__cogniaE2EWebRtc` seam. Exit 0 on success, 1 otherwise.
 * WEBRTC_PAIR_FORCE_RELAY=1 makes real ICE gather no usable candidates and
 * requires RPC/events to succeed over the encrypted signaling data lane.
 * WEBRTC_PAIR_SIGNALING_URL uses a deployed rendezvous. An optional
 * WEBRTC_PAIR_BROWSER_ORIGIN serves the local export under an allowed origin
 * through Playwright asset routing; the WSS connection is never intercepted.
 * Neither mode substitutes for a two-device LAN/cellular acceptance run.
 */

import { spawn, spawnSync } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { randomBytes, webcrypto } from "node:crypto"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

import { closeHttpServer } from "../e2e/close-http-server.mjs"
import { createOutServer, exportHasE2eMarker } from "../e2e/serve-out.mjs"

const { desktopBuildLimits } = createRequire(import.meta.url)("../e2e/playwright-options.ts")
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
// The relay lives in cognia-labs/cognia-services. Build it from a checkout of
// the revision the app pins: `pnpm cognia-services:fetch` makes one under
// .cache/, or point COGNIA_SERVICES_ROOT at your own clone.
const SERVICES_ROOT =
  process.env.COGNIA_SERVICES_ROOT ?? path.join(REPO, ".cache", "cognia-services")
const SIGNALING_DIR = path.join(SERVICES_ROOT, "services", "signaling-server")
const PROFILE = process.env.WEBRTC_PAIR_PROFILE ?? "debug"
// The src-tauri crate is part of the ROOT cargo workspace, so its binaries
// land in <repo>/target/, NOT src-tauri/target/ (the signaling server below is
// a SEPARATE workspace with its own target/).
const HARNESS_BIN = path.join(
  REPO,
  "target",
  PROFILE,
  `cognia-webrtc-peer${process.platform === "win32" ? ".exe" : ""}`
)
const SIGNALING_BIN = path.join(
  SIGNALING_DIR,
  "target",
  PROFILE,
  `cognia-signaling-server${process.platform === "win32" ? ".exe" : ""}`
)
const OUT_ROOT = path.join(REPO, "out")
const REMOTE_SIGNALING_URL = process.env.WEBRTC_PAIR_SIGNALING_URL
const FORCE_RELAY = process.env.WEBRTC_PAIR_FORCE_RELAY === "1"

function log(...args) {
  console.log("[pair]", ...args)
}
function fatal(msg) {
  throw new Error(msg)
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

export function buildEnvironment(parent) {
  return { ...parent, ...desktopBuildLimits(parent) }
}

function cargoBuild(cwd, args, label) {
  log(`building ${label}…`)
  const res = spawnSync("cargo", ["build", ...args], {
    cwd,
    env: buildEnvironment(process.env),
    stdio: "inherit",
    shell: process.platform === "win32",
  })
  if (res.status !== 0) fatal(`cargo build (${label}) exited ${res.status}`)
}

function ensureBinaries() {
  if (process.env.WEBRTC_PAIR_SKIP_BUILD === "1") {
    log("skipping cargo build (WEBRTC_PAIR_SKIP_BUILD=1)")
  } else {
    const profileArgs = PROFILE === "release" ? ["--release"] : []
    if (!existsSync(path.join(SIGNALING_DIR, "Cargo.toml")))
      fatal(
        `no signaling server at ${SIGNALING_DIR}; run \`pnpm cognia-services:fetch\` or set COGNIA_SERVICES_ROOT`
      )
    cargoBuild(SIGNALING_DIR, profileArgs, "signaling-server")
    cargoBuild(
      path.join(REPO, "src-tauri"),
      [...profileArgs, "--features", "webrtc-harness", "--bin", "cognia-webrtc-peer"],
      "cognia-webrtc-peer"
    )
  }
  if (!existsSync(SIGNALING_BIN)) fatal(`signaling server binary not found: ${SIGNALING_BIN}`)
  if (!existsSync(HARNESS_BIN)) fatal(`harness binary not found: ${HARNESS_BIN}`)
}

function ensureExport() {
  if (!existsSync(path.join(OUT_ROOT, "index.html"))) {
    fatal(`static export missing at ${OUT_ROOT} — run \`pnpm test:e2e:build\` first`)
  }
  if (!exportHasE2eMarker(OUT_ROOT)) {
    fatal(
      "static export was built WITHOUT NEXT_PUBLIC_E2E=1 — the __cogniaE2EWebRtc seam is absent; run `pnpm test:e2e:build`"
    )
  }
}

// ---------------------------------------------------------------------------
// Process lifecycle
// ---------------------------------------------------------------------------

async function bounded(operation, timeoutMs, message) {
  let timer
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function stopChild(child, quit = false) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return
  const exit = new Promise((resolve) => child.once("exit", resolve))
  const force = setTimeout(() => child.kill("SIGKILL"), 2000)
  try {
    if (quit && child.stdin.writable) child.stdin.end("quit\n")
    else child.kill("SIGTERM")
    await bounded(exit, 4000, "child process did not exit after SIGKILL")
  } finally {
    clearTimeout(force)
  }
}

async function launchBrowser(loadPlaywright) {
  // Playwright reads PWDEBUG at import time and can override headless mode.
  const previous = process.env.PWDEBUG
  try {
    process.env.PWDEBUG = "0"
    const { chromium } = await loadPlaywright()
    return await chromium.launch({ headless: true, args: ["--no-sandbox"] })
  } finally {
    if (previous === undefined) delete process.env.PWDEBUG
    else process.env.PWDEBUG = previous
  }
}

function startSignaling(browserOrigin, spawnChild) {
  return spawnChild(SIGNALING_BIN, ["--bind", "127.0.0.1:0"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      RUST_LOG: "info",
      NO_COLOR: "1",
      SIGNALING_ALLOWED_ORIGINS: browserOrigin,
    },
  })
}

function signalingPort(child) {
  return new Promise((resolve, reject) => {
    let buffered = ""
    const fail = (error) => {
      clearTimeout(timeout)
      reject(error)
    }
    const timeout = setTimeout(() => {
      fail(new Error(`signaling server did not announce a port in 10s:\n${buffered}`))
    }, 10_000)
    const onChunk = (chunk) => {
      buffered += chunk.toString().replace(/\x1b\[[0-9;]*m/g, "")
      const m = buffered.match(/bound=127\.0\.0\.1:(\d+)\s/)
      if (m) {
        clearTimeout(timeout)
        child.stdout.removeListener("data", onChunk)
        child.stdout.resume()
        resolve(Number(m[1]))
      }
    }
    child.stdout.on("data", onChunk)
    child.stderr.resume()
    child.once("error", fail)
    child.once("exit", (code) => {
      fail(new Error(`signaling server exited early with code ${code}`))
    })
  })
}

// ---------------------------------------------------------------------------
// Harness desktop peer
// ---------------------------------------------------------------------------

/**
 * Start the Rust answerer and observe its reported tier for each transition.
 */
export function startHarnessPeer(
  { signalingUrl, rid, roomDescriptor, desktopPrivateKey, deviceId },
  spawnChild = spawn
) {
  const child = spawnChild(
    HARNESS_BIN,
    [
      "--signaling",
      signalingUrl,
      "--rid",
      rid,
      "--room-descriptor",
      JSON.stringify(roomDescriptor),
      "--signing-private-key",
      desktopPrivateKey,
      "--device-id",
      deviceId,
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, COGNIA_LOG: process.env.COGNIA_LOG ?? "info" },
    }
  )
  let tier
  let failure
  const waiters = new Set()
  let buffer = ""
  const fail = (error) => {
    failure = error
    for (const waiter of waiters) waiter.reject(error)
  }
  child.once("error", fail)
  child.stdin.on("error", fail)
  child.once("exit", (code, signal) => fail(new Error(`harness peer exited: ${signal ?? code}`)))
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString()
    let nl
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      if (!line) continue
      try {
        const message = JSON.parse(line)
        if (message.kind !== "tier") continue
        tier = message.tier
        for (const waiter of waiters) {
          if (waiter.target === tier) waiter.resolve()
        }
      } catch {
        // non-JSON log noise — ignore
      }
    }
  })
  child.stderr.on("data", (c) => {
    if (process.env.WEBRTC_PAIR_DEBUG === "1") process.stderr.write(`[peer] ${c}`)
  })

  return {
    async waitForTier(target, timeoutMs = 15_000) {
      if (failure) throw failure
      if (tier === target) return
      const { promise, resolve, reject } = Promise.withResolvers()
      const waiter = { target, resolve, reject }
      waiters.add(waiter)
      try {
        await bounded(promise, timeoutMs, `harness peer: timed out waiting for tier=${target}`)
      } finally {
        waiters.delete(waiter)
      }
    },
    emitEvent(event, payload) {
      if (failure) throw failure
      child.stdin.write(`emit-event ${event} ${JSON.stringify(payload)}\n`)
    },
    stop: () => stopChild(child, true),
  }
}

// ---------------------------------------------------------------------------
// Browser side (real TransportRtc via the __cogniaE2EWebRtc seam)
// ---------------------------------------------------------------------------

function makeBrowserApi(page) {
  return {
    connect: (opts) => page.evaluate((o) => window.__cogniaE2EWebRtc.connect(o), opts),
    connectNoWait: (opts) =>
      // Kick off connect() but DON'T await it — used by P2/P6 to observe an
      // in-flight state. Returns immediately.
      page.evaluate((o) => {
        window.__cogniaE2EWebRtc.connect(o).catch(() => undefined)
      }, opts),
    getState: () => page.evaluate(() => window.__cogniaE2EWebRtc.getState()),
    candidateKind: () => page.evaluate(() => window.__cogniaE2EWebRtc.getSelectedCandidateKind()),
    call: (method, params) =>
      page.evaluate(([m, p]) => window.__cogniaE2EWebRtc.call(m, p), [method, params]),
    subscribe: (event) => page.evaluate((e) => window.__cogniaE2EWebRtc.subscribe(e), event),
    events: (event) => page.evaluate((e) => window.__cogniaE2EWebRtcEvents[e] ?? [], event),
    reconnectNow: () => page.evaluate(() => window.__cogniaE2EWebRtc.reconnectNow()),
    close: () => page.evaluate(() => window.__cogniaE2EWebRtc.close()),
  }
}

async function waitForBrowserState(api, target, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let last = ""
  while (Date.now() < deadline) {
    last = await api.getState()
    if (last === target) return
    await delay(100)
  }
  throw new Error(`browser: timed out waiting for state ${target}; last=${last}`)
}

async function waitForAnyBrowserState(api, targets, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let last = ""
  while (Date.now() < deadline) {
    last = await api.getState()
    if (targets.includes(last)) return last
    await delay(50)
  }
  throw new Error(`browser: timed out waiting for one of ${targets}; last=${last}`)
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

function encodeFields(fields) {
  const encoded = fields.map((field) => Buffer.from(String(field), "utf8"))
  const parts = []
  for (const field of encoded) {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(field.byteLength)
    parts.push(length, field)
  }
  return Buffer.concat(parts)
}

async function signingIdentity() {
  const pair = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])
  const [publicRaw, privateJwk] = await Promise.all([
    webcrypto.subtle.exportKey("raw", pair.publicKey),
    webcrypto.subtle.exportKey("jwk", pair.privateKey),
  ])
  return {
    publicKey: Buffer.from(publicRaw).toString("base64url"),
    privateJwk,
  }
}

async function freshRoom() {
  const [desktop, mobile] = await Promise.all([signingIdentity(), signingIdentity()])
  const roomNonce = randomBytes(16).toString("base64url")
  const notAfter = Date.now() + 60 * 60 * 1000
  const digest = await webcrypto.subtle.digest(
    "SHA-256",
    encodeFields([roomNonce, desktop.publicKey, mobile.publicKey, notAfter])
  )
  const rid = Buffer.from(digest).toString("base64url")
  return {
    rid,
    roomDescriptor: {
      roomId: rid,
      roomNonce,
      desktopSigningKey: desktop.publicKey,
      mobileSigningKey: mobile.publicKey,
      notAfter,
    },
    desktopPrivateKey: desktop.privateJwk.d,
    mobilePrivateKeyJwk: mobile.privateJwk,
    deviceId: `dev-${randomBytes(4).toString("hex")}`,
  }
}

export async function checkRpc(api) {
  try {
    await api.call("session_list", { limit: 1, offset: 0 })
  } catch (err) {
    const msg = String(err)
    if (/service_unavailable|app_handle not available/.test(msg)) return
    fatal(`P3: expected service_unavailable error, got ${msg}`)
  }
  fatal("P3: expected the harness to reject session_list, but it succeeded")
}

export function checkEvents(received) {
  if (received.length !== 2 || received[0].payload?.n !== 1 || received[1].payload?.n !== 2) {
    fatal("P4: expected the two emitted events in order")
  }
  const seqs = received.map((e) => e.seq)
  if (!seqs.every(Number.isSafeInteger) || seqs[0] < 1 || seqs[1] <= seqs[0]) {
    fatal(`P4: invalid event sequence: ${seqs}`)
  }
  log(`P4 OK — ${received.length} events, seqs=${seqs}`)
}

export async function runPair({
  outServer = createOutServer(OUT_ROOT),
  remote = REMOTE_SIGNALING_URL,
  spawnChild = spawn,
  loadPlaywright = () => import("@playwright/test"),
} = {}) {
  let localSignaling
  let browser
  let peer = null
  const errors = []
  try {
    const httpPort = await new Promise((resolve, reject) => {
      outServer.once("error", reject)
      outServer.listen(0, "127.0.0.1", () => resolve(outServer.address().port))
    })
    const pageUrl = `http://127.0.0.1:${httpPort}/`
    log(`static export on ${pageUrl}`)

    let signalingUrl = remote
    if (!signalingUrl) {
      localSignaling = startSignaling(new URL(pageUrl).origin, spawnChild)
      signalingUrl = `ws://127.0.0.1:${await signalingPort(localSignaling)}/signaling`
    }
    log(`signaling server on ${signalingUrl}`)

    browser = await launchBrowser(loadPlaywright)
    const page = await browser.newPage()
    // Observe real channels: `open` also means signaling-relay availability
    // since ADR-0170. Force-relay exercises that fallback with real ICE but
    // no usable candidates (relay policy and no configured TURN server).
    await page.addInitScript(
      ({ forceRelay }) => {
        window.__cogniaPairChannels = []
        const NativePeer = window.RTCPeerConnection
        window.RTCPeerConnection = class extends NativePeer {
          constructor(config) {
            super(forceRelay ? { ...config, iceServers: [], iceTransportPolicy: "relay" } : config)
          }
          createDataChannel(...args) {
            const channel = super.createDataChannel(...args)
            window.__cogniaPairChannels.push(channel)
            return channel
          }
        }
      },
      { forceRelay: FORCE_RELAY }
    )
    const assertCarrier = async () => {
      if (FORCE_RELAY) {
        const open = await page.evaluate(() =>
          window.__cogniaPairChannels.some((channel) => channel.readyState === "open")
        )
        if (open) fatal("relay-only scenario unexpectedly opened a DataChannel")
      } else {
        await page.waitForFunction(
          () =>
            window.__cogniaPairChannels.some(
              (channel) => channel.label === "cognia.signaling" && channel.readyState === "open"
            ),
          null,
          { timeout: 15_000 }
        )
      }
    }
    // The local export can run under an explicitly allowed browser origin
    // to test the deployed rendezvous without changing its production policy.
    // Only application assets are intercepted; signaling uses the real WSS.
    const browserOrigin = process.env.WEBRTC_PAIR_BROWSER_ORIGIN
    if (browserOrigin) {
      await page.route(`${browserOrigin}/**`, async (route) => {
        const source = new URL(route.request().url())
        const response = await page.request.get(
          new URL(source.pathname + source.search, pageUrl).href
        )
        await route.fulfill({ response })
      })
    }
    const browserDiagnostics = []
    page.on("console", (message) => {
      if (message.type() === "error" || message.type() === "warning") {
        browserDiagnostics.push(`console.${message.type()}: ${message.text()}`)
      }
    })
    page.on("pageerror", (error) => {
      browserDiagnostics.push(`pageerror: ${error.message}`)
    })
    page.on("requestfailed", (request) => {
      browserDiagnostics.push(
        `requestfailed: ${request.url()} (${request.failure()?.errorText ?? "unknown"})`
      )
    })
    await page.goto(browserOrigin ? `${browserOrigin}/` : pageUrl)
    try {
      await page.waitForFunction(() => window.__cogniaE2EWebRtcReady === true, null, {
        timeout: 20_000,
      })
    } catch (error) {
      // The plugin schema can race the base Dexie open on a brand-new browser
      // profile. Reloading closes the old realm's connection so the already-
      // pending upgrade can complete; retry once instead of turning this
      // unrelated first-open race into a false WebRTC failure.
      if (browserDiagnostics.some((line) => line.includes("schema upgrade still blocked"))) {
        browserDiagnostics.push("retry: reloading after the first-open Dexie upgrade race")
        await page.reload()
        try {
          await page.waitForFunction(() => window.__cogniaE2EWebRtcReady === true, null, {
            timeout: 30_000,
          })
          browserDiagnostics.length = 0
        } catch {
          // Fall through to the diagnostic error below.
        }
      }
      if (await page.evaluate(() => window.__cogniaE2EWebRtcReady === true)) {
        // The retry succeeded.
      } else {
        const details = browserDiagnostics.length
          ? browserDiagnostics.slice(-20).join("\n")
          : "no browser diagnostics captured"
        throw new Error(`E2E globals did not become ready:\n${details}`, { cause: error })
      }
    }
    const api = makeBrowserApi(page)

    // ── P1 — cold start, desktop already present ────────────────────────────
    {
      log("P1: cold start (desktop already in room)")
      const room = await freshRoom()
      peer = startHarnessPeer({ signalingUrl, ...room }, spawnChild)
      await peer.waitForTier("awaiting") // desktop subscribed, room ready
      await api.connect({
        signalingUrl,
        rendezvousId: room.rid,
        signalingRoomDescriptor: room.roomDescriptor,
        signalingPrivateKeyJwk: room.mobilePrivateKeyJwk,
        deviceId: room.deviceId,
        peerWaitTimeoutMs: 15_000,
        negotiationTimeoutMs: 15_000,
      })
      await waitForBrowserState(api, "open")
      await assertCarrier()
      const kind = await api.candidateKind()
      if (!FORCE_RELAY && !["host", "srflx", "prflx"].includes(kind)) {
        fatal(`P1: expected a direct candidate, got ${kind}`)
      }
      log(`P1 OK — carrier=${FORCE_RELAY ? "signaling-relay" : "datachannel"}, candidate=${kind}`)

      // ── P3 — RPC round-trip (reuse the open P1 channel) ───────────────────
      log("P3: RPC round-trip")
      // No dispatch host in the harness → structured service_unavailable frame.
      await checkRpc(api)
      log("P3 OK — inbound RPC answered with the documented service_unavailable frame")

      // ── P4 — event delivery (desktop → browser) ───────────────────────────
      log("P4: event delivery + seq monotonicity")
      await api.subscribe("claude://message")
      peer.emitEvent("claude://message", { n: 1 })
      peer.emitEvent("claude://message", { n: 2 })
      const deadline = Date.now() + 10_000
      let received = []
      while (Date.now() < deadline) {
        received = await api.events("claude://message")
        if (received.length >= 2) break
        await delay(100)
      }
      checkEvents(received)

      // ── P5 — mid-session disconnect + auto-reconnect ──────────────────────
      log("P5: mid-session disconnect → reconnect")
      await peer.stop()
      peer = null
      await waitForAnyBrowserState(api, ["reconnecting", "awaiting-peer", "failed"], 15_000)
      // Bring the desktop back; the TS backoff schedule re-handshakes.
      peer = startHarnessPeer({ signalingUrl, ...room }, spawnChild)
      await waitForBrowserState(api, "open", 30_000)
      await assertCarrier()
      await peer.waitForTier(FORCE_RELAY ? "relayed" : "connected")
      log("P5 OK — recovered to open after the peer restarted")

      // ── P7 — graceful close ───────────────────────────────────────────────
      log("P7: graceful close")
      await api.close()
      // The harness peer sees the room empty (peerLeft) and drops back to
      // awaiting; that transition proves it observed our teardown.
      await peer.waitForTier("awaiting", 10_000)
      log("P7 OK — peer observed teardown")
      await peer.stop()
      peer = null
    }

    // ── P2 — cold-start RACE (mobile subscribes first) ──────────────────────
    {
      log("P2: cold-start race (mobile subscribes before desktop) — F1 regression guard")
      const room = await freshRoom()
      // Browser connects into an EMPTY room. Pre-F1 it would fire an offer the
      // server drops, then 8s-timeout. Post-F1 it must hold in awaiting-peer.
      await api.connectNoWait({
        signalingUrl,
        rendezvousId: room.rid,
        signalingRoomDescriptor: room.roomDescriptor,
        signalingPrivateKeyJwk: room.mobilePrivateKeyJwk,
        deviceId: room.deviceId,
        peerWaitTimeoutMs: 25_000,
        negotiationTimeoutMs: 8_000,
      })
      await waitForBrowserState(api, "awaiting-peer", 10_000)
      // Give it a beat well past the 8s negotiation timeout to prove it does
      // NOT fail (the bug's signature).
      await delay(8_500)
      const stillWaiting = await api.getState()
      if (stillWaiting !== "awaiting-peer") {
        fatal(`P2: expected to hold in awaiting-peer, got ${stillWaiting}`)
      }
      // Now the desktop joins → handshake completes.
      peer = startHarnessPeer({ signalingUrl, ...room }, spawnChild)
      await waitForBrowserState(api, "open", 30_000)
      await assertCarrier()
      log("P2 OK — mobile-first cold start completed once the desktop joined")
    }

    // ── P6 — reconnectNow() during negotiation returns 'busy' (F3) ───────────
    {
      log("P6: reconnectNow() during in-flight negotiation — F3 regression guard")
      // From the open P2 channel, force a fresh handshake and immediately
      // (while it's re-negotiating) call reconnectNow again.
      const [first, second, inflight] = await page.evaluate(() => {
        const first = window.__cogniaE2EWebRtc.reconnectNow()
        const inflight = window.__cogniaE2EWebRtc.getState()
        return [first, window.__cogniaE2EWebRtc.reconnectNow(), inflight]
      })
      if (first !== "started") fatal(`P6: first reconnectNow expected 'started', got ${first}`)
      if (second !== "busy") {
        fatal(
          `P6: reconnectNow during ${inflight} expected 'busy' (not a false success), got ${second}`
        )
      }
      log(`P6 OK — reconnectNow during ${inflight} returned 'busy'`)
      await api.close()
      await peer.stop()
      peer = null
    }
  } catch (error) {
    errors.push(error)
  } finally {
    const cleanup = await Promise.allSettled([
      peer?.stop(),
      stopChild(localSignaling),
      outServer.listening &&
        bounded(closeHttpServer(outServer), 5000, "export server did not close"),
      browser && bounded(browser.close(), 5000, "browser did not close"),
    ])
    for (const result of cleanup) {
      if (result.status === "rejected") errors.push(result.reason)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, "WebRTC pair run and cleanup failed")
  log("OK — all scenarios passed")
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    ensureBinaries()
    ensureExport()
    await runPair()
  } catch (err) {
    console.error("[pair] FAIL:", err)
    process.exit(1)
  }
}
