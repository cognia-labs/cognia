import { AsyncLocalStorage } from "node:async_hooks"
import crypto from "node:crypto"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { RemoteBrowserError } from "./browser-errors.mjs"
import { LocalDownloadTracker } from "./download-tracker.mjs"
import { reserveUniquePath, resolveLocalUploads, safeFilename } from "./local-files.mjs"
import { encodeBody, redactHeaders } from "./network-details.mjs"
import {
  LocalNetworkPolicy,
  NetworkPolicy,
  normalizeProxyConfig,
  proxyResolverRule,
  redactProxyConfig,
} from "./network-policy.mjs"
import { WarmBrowserPool } from "./warm-pool.mjs"
import {
  CREDENTIAL_BINDING,
  OVERLAY_TRANSPORT_SCRIPT,
  CREDENTIAL_CAPTURE_SCRIPT,
  LOGIN_REGISTRY_KEY,
  clearStorageInPage,
  detectLoginFormsInPage,
  fitPageToWidth,
  findWithoutOverlay,
  readStorageInPage,
  resolveLoginRegistryEntry,
  writeStorageInPage,
} from "./page-scripts.mjs"
import {
  MAX_SELECTIONS,
  SELECTION_SIGNAL_BINDING,
  SelectionError,
  normalizeAdjustRequest,
  normalizeAdjustResult,
  normalizePanelLabels,
  normalizeSelectionDrain,
  normalizeSelectionForRef,
} from "./element-selection.mjs"
import { keyChord, keyEventPayload, modifierName } from "./keyboard.mjs"
import { encodeMediaFrame } from "./protocol.mjs"
import {
  SubmissionGuard,
  assertSubmissionGuardMode,
  isSubmissionRequest,
} from "./submission-guard.mjs"

const SECRET_FIELD =
  /password|passcode|one[\s-]?time|otp|token|secret|verification[\s-]?code|密码|口令|验证码/i

const ACT_AT_ACTIONS = new Set(["click", "double_click", "hover"])
const ACT_AT_BUTTONS = new Set(["left", "middle", "right"])

function normalizeModifiers(raw) {
  return Array.isArray(raw) ? raw.map(modifierName) : []
}

/** Scroll one element's content; `:root` is the page. Runs in the page. */
function scrollElementBy(node, { direction, amount }) {
  const box =
    node === node.ownerDocument.documentElement
      ? (node.ownerDocument.scrollingElement ?? node)
      : node
  const horizontal = direction === "left" || direction === "right"
  const by = direction === "left" || direction === "up" ? -amount : amount
  box.scrollBy({ [horizontal ? "left" : "top"]: by, behavior: "instant" })
}

/** The one fixed call a recording makes in its isolated world. */
function recordingCall(action) {
  return `typeof __cogniaRecordingControl === "function" ? __cogniaRecordingControl(${JSON.stringify(action)}) : null`
}

/** `session.create` fields only local mode (ADR-0201) accepts. */
export const LOCAL_SESSION_FIELDS = Object.freeze([
  "kind",
  "headless",
  "executablePath",
  "extensionPaths",
  "cdpEndpoint",
  "downloadsDir",
  "uploadRoots",
  "allowFileUrls",
  "viewport",
  "deviceScaleFactor",
  "purpose",
  "disableExtensions",
  "captureCredentials",
  "injectOverlay",
])

export const DOCUMENT_VIEWER_PROFILE = "cognia-document-viewer"
export const DOCUMENT_VIEWER_OP_REFUSED = "browser_document_viewer_op_refused"
function isDocumentViewerProfile(profileId) {
  return (
    typeof profileId === "string" &&
    profileId.replace(/[. ]+$/, "").toLowerCase() === DOCUMENT_VIEWER_PROFILE
  )
}
export const DOCUMENT_VIEWER_OPS = Object.freeze([
  "browser.session.close",
  "browser.navigate",
  "browser.back",
  "browser.forward",
  "browser.reload",
  "browser.stop",
  "browser.page",
  "browser.pages",
  "browser.page.create",
  "browser.page.activate",
  "browser.page.close",
  "browser.input",
  "browser.press-key",
  "browser.scroll",
  "browser.set-zoom",
  "browser.find",
  "browser.find.clear",
  "browser.dialog.handle",
  "browser.screencast.start",
  "browser.screencast.ack",
  "browser.cancel",
  "browser.wait.load",
  "browser.emulate",
])

function isViewerViewportPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
  if (
    Object.keys(payload).some(
      (key) => !["sessionId", "pageId", "viewport", "synchronizeFrame"].includes(key)
    )
  )
    return false
  if (["sessionId", "pageId"].some((key) => typeof payload[key] !== "string" || !payload[key]))
    return false
  if (Object.hasOwn(payload, "synchronizeFrame") && typeof payload.synchronizeFrame !== "boolean")
    return false
  const viewport = payload.viewport
  return (
    !!viewport &&
    typeof viewport === "object" &&
    !Array.isArray(viewport) &&
    Object.keys(viewport).every((key) =>
      ["width", "height", "deviceScaleFactor", "fitToWidth"].includes(key)
    ) &&
    ["width", "height"].every(
      (key) => Number.isInteger(viewport[key]) && viewport[key] >= 1 && viewport[key] <= 8192
    ) &&
    typeof viewport.deviceScaleFactor === "number" &&
    Number.isFinite(viewport.deviceScaleFactor) &&
    viewport.deviceScaleFactor >= 0.5 &&
    viewport.deviceScaleFactor <= 4 &&
    (!Object.hasOwn(viewport, "fitToWidth") || typeof viewport.fitToWidth === "boolean")
  )
}

/**
 * Local fit-to-width runs off the frame path: at most one layout check per
 * window, triggered by screencast damage (load, reflow, resize all paint).
 */
const FIT_CHECK_INTERVAL_MS = 150

const MAX_SNAPSHOT_NODES = 2000
const MAX_FRAME_SCANS = 4
const MAX_TRACKED_REQUESTS = 200
const MAX_DIAGNOSTIC_ENTRIES = 500
const MAX_DIAGNOSTIC_BYTES = 256 * 1024
const MAX_DIAGNOSTIC_STRING = 4096

// Bound collectors independently of renderer drains (hidden/background pages
// may have no reader). Keep existing array responses and attach loss metadata.
function appendDiagnostic(record, kind, entry) {
  for (const field of ["text", "url", "method"]) {
    if (typeof entry[field] === "string" && entry[field].length > MAX_DIAGNOSTIC_STRING) {
      entry[field] = entry[field].slice(0, MAX_DIAGNOSTIC_STRING)
      entry.truncated = true
    }
  }
  const bytes = (record.diagnosticBytes ??= { console: 0, network: 0 })
  const dropped = (record.diagnosticDropped ??= { console: 0, network: 0 })
  const entries = record[kind]
  entries.push(entry)
  bytes[kind] += Buffer.byteLength(JSON.stringify(entry)) + 1
  while (entries.length > MAX_DIAGNOSTIC_ENTRIES || bytes[kind] > MAX_DIAGNOSTIC_BYTES - 100) {
    bytes[kind] -= Buffer.byteLength(JSON.stringify(entries.shift())) + 1
    dropped[kind]++
  }
}

// Cursors count appended entries, including those evicted by the byte budget.
// One unlabelled Agent and independent observers share the same bounded data.
function readDiagnostics(record, kind, readerId) {
  const cursors = (record.diagnosticCursors ??= { console: new Map(), network: new Map() })[kind]
  const start = record.diagnosticDropped?.[kind] ?? 0
  const cursor = cursors.get(readerId) ?? 0
  const entries = record[kind].slice(Math.max(0, cursor - start))
  if (cursor < start && entries.length)
    entries[0] = { ...entries[0], droppedBefore: start - cursor }
  cursors.delete(readerId)
  cursors.set(readerId, start + record[kind].length)
  // Viewer instances can reconnect with a different id. Never evict the Agent.
  if (cursors.size > 16) {
    for (const key of cursors.keys()) {
      if (key !== undefined) {
        cursors.delete(key)
        break
      }
    }
  }
  return entries
}

const CREDENTIAL_DEDUPE_MS = 10_000
/** How long a held action waits for a navigation it caused to reach the route. */
const SUBMISSION_SETTLE_MS = 150
/** How long `drainSubmissions` waits for a user-chrome page to say whether a service worker controls it. */
const SUBMISSION_PROBE_TIMEOUT_MS = 500
const MAX_EXTENSIONS = 64
const EXTENSION_ID = /^[a-p]{32}$/

export { RemoteBrowserError }

function parseEnvelope(value) {
  return typeof value === "string" ? JSON.parse(value) : value
}

/** A URL without its fragment, so a hash change does not read as another document. */
function urlWithoutHash(url) {
  const hash = url.indexOf("#")
  return hash < 0 ? url : url.slice(0, hash)
}

function pageMainFrame(page) {
  return typeof page.mainFrame === "function" ? page.mainFrame() : page.mainFrame
}

/** A visited page and its sessionStorage are untrusted recording producers. */
function normalizeRecordingSteps(raw) {
  const invalid = () =>
    new RemoteBrowserError("browser_recording_invalid", "Invalid recording steps")
  if (Buffer.byteLength(typeof raw === "string" ? raw : JSON.stringify(raw ?? null)) > 1_048_576) {
    throw invalid()
  }
  let steps
  try {
    steps = parseEnvelope(raw)
  } catch {
    throw invalid()
  }
  if (!Array.isArray(steps) || steps.length > 500) throw invalid()
  const text = (value, limit = 16384) => {
    if (typeof value !== "string" || value.length > limit) throw invalid()
    return value
  }
  return steps.flatMap((step) => {
    if (!step || typeof step !== "object" || !Number.isFinite(step.at)) throw invalid()
    const result = { act: step.act, at: step.at }
    if (step.target !== undefined) {
      const target = step.target
      if (!target || typeof target !== "object") throw invalid()
      result.target = { selector: text(target.selector, 4096) }
      for (const key of ["role", "name", "domPath"]) {
        result.target[key] = target[key] == null ? null : text(target[key], 4096)
      }
      if (target.row !== undefined) result.target.row = text(target.row, 4096)
    }
    const secret =
      step.secret === true ||
      SECRET_FIELD.test(`${result.target?.name ?? ""} ${result.target?.selector ?? ""}`)
    switch (step.act) {
      case "click":
      case "double_click":
      case "hover":
      case "fill":
      case "select":
        if (!result.target) throw invalid()
        if (step.act === "fill" || step.act === "select")
          result.value = secret ? "" : text(step.value)
        if (step.act === "fill" && secret) result.secret = true
        if (step.modifiers !== undefined) {
          if (
            !Array.isArray(step.modifiers) ||
            step.modifiers.some((m) => !["ctrl", "alt", "shift", "meta"].includes(m))
          )
            throw invalid()
          result.modifiers = step.modifiers
        }
        break
      case "press_key":
        result.key = text(step.key, 128)
        if (secret && result.key.split("+").at(-1)?.length === 1) return []
        break
      case "navigate":
        result.url = text(step.url)
        break
      case "wait_for":
        result.text = text(step.text)
        break
      case "scroll":
        if (
          !["up", "down", "left", "right"].includes(step.direction) ||
          !Number.isFinite(step.amount)
        )
          throw invalid()
        result.direction = step.direction
        result.amount = step.amount
        break
      default:
        throw invalid()
    }
    return [result]
  })
}

async function pageSummary(record, pageId, activePageId, inventoryRevision) {
  const url = record.page.url()
  // Chromium blocks page evaluations while an application dialog is open.
  const title = record.pendingDialog ? (record.lastTitle ?? "") : await record.page.title()
  record.lastTitle = title
  return {
    id: pageId,
    ...(inventoryRevision !== undefined ? { inventoryRevision } : {}),
    // Chromium commits this internal document after a network failure. It is
    // not an address the user can revisit; retain the main-frame destination.
    url: url.startsWith("chrome-error:") ? record.navigationUrl : url,
    title,
    active: pageId === activePageId,
    ...(record.pendingDialog ? { dialog: record.pendingDialog.metadata } : {}),
    ...(record.loading !== undefined ? { loading: record.loading } : {}),
    ...(record.loadError ? { loadError: record.loadError } : {}),
    ...(record.openerPageId ? { openerId: record.openerPageId } : {}),
    ...(record.zoom !== undefined ? { zoom: record.zoom } : {}),
    ...(record.fitToWidth !== undefined ? { fitToWidth: record.fitToWidth } : {}),
  }
}

/**
 * The page an operation was addressed to (`payload.pageId`), for as long as
 * that operation runs — awaits and callbacks included.
 *
 * Every page-level operation acts on "the page" without naming it. That used
 * to mean the session's active page, the one the screencast shows, which was
 * fine while one viewer and one agent shared one tab. Several conversations
 * now keep their own tabs in one session (ADR-0214, D10): a background task's
 * agent must keep driving its own page while the user looks at another one.
 * An addressed operation resolves "the page" to the one it named; an
 * unaddressed one still means the active page, so every existing caller keeps
 * its meaning.
 */
const pageTarget = new AsyncLocalStorage()
const controller = new AsyncLocalStorage()

function checkControl(session, epoch = controller.getStore()?.epoch) {
  if (epoch !== undefined && (!Number.isSafeInteger(epoch) || epoch < session.controlEpoch)) {
    throw new RemoteBrowserError("browser_control_stale", "Control has changed")
  }
}

/**
 * The per-page half of the action bookkeeping: an in-flight action, the
 * dialog it ran into, and who is waiting to hear about one. Kept per page so
 * an action on one tab neither waits for nor is refused by another tab's.
 */
function newActionLane() {
  return {
    pendingDialog: null,
    pendingAction: null,
    dialogWaiters: new Set(),
    actionInFlight: false,
  }
}

function assertProfileId(profileId) {
  if (
    typeof profileId !== "string" ||
    profileId === "." ||
    profileId === ".." ||
    !/^[a-zA-Z0-9._-]{1,128}$/.test(profileId)
  ) {
    throw new RemoteBrowserError("browser_profile_invalid", "Browser profile id is invalid")
  }
}

function invalidOption(message) {
  return new RemoteBrowserError("browser_session_option_invalid", message)
}

function absolutePathList(value, field, { max = 256, forbidComma = false } = {}) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > max) throw invalidOption(`${field} must be a list`)
  return value.map((entry) => {
    if (typeof entry !== "string" || !path.isAbsolute(entry)) {
      throw invalidOption(`${field} entries must be absolute paths`)
    }
    if (forbidComma && entry.includes(",")) {
      throw invalidOption(`${field} entries must not contain commas`)
    }
    return path.resolve(entry)
  })
}

/** A screencast frame's CSS viewport, when its metadata carries one. */
function cssViewportOf(metadata) {
  const width = Math.round(Number(metadata?.deviceWidth))
  const height = Math.round(Number(metadata?.deviceHeight))
  return width > 0 && height > 0 ? { width, height } : null
}

function clampViewport(viewport, fallback, limits = { min: 200, width: 1600, height: 1200 }) {
  if (viewport === undefined || viewport === null) return { ...fallback }
  const width = Number(viewport.width)
  const height = Number(viewport.height)
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < limits.min ||
    height < limits.min
  ) {
    throw invalidOption(`viewport must have integer width and height of at least ${limits.min}`)
  }
  return { width: Math.min(width, limits.width), height: Math.min(height, limits.height) }
}

/**
 * The user's Chrome is only ever reached through its own loopback DevTools
 * endpoint (discovered in Rust from `DevToolsActivePort`); anything else is a
 * configuration error, never a remote browser.
 */
export function assertLoopbackCdpEndpoint(endpoint) {
  let url
  try {
    url = new URL(endpoint)
  } catch {
    throw new RemoteBrowserError("browser_cdp_endpoint_invalid", "CDP endpoint is invalid")
  }
  const host = url.hostname.replace(/^\[|\]$/g, "")
  if (
    !["ws:", "http:"].includes(url.protocol) ||
    !["127.0.0.1", "localhost", "::1"].includes(host) ||
    !url.port
  ) {
    throw new RemoteBrowserError(
      "browser_cdp_endpoint_invalid",
      "CDP endpoint must be a loopback ws:// or http:// address"
    )
  }
  return url.toString()
}

function normalizeCookieDomain(domain) {
  if (domain === undefined || domain === null || domain === "") return null
  if (typeof domain !== "string" || domain.length > 253) {
    throw new RemoteBrowserError("browser_cookie_invalid", "Cookie domain is invalid")
  }
  return domain.trim().toLowerCase().replace(/^\./, "")
}

/** Common multi-label public suffixes that must never be treated as a site boundary (F18). */
const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "net.uk",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "com.au",
  "net.au",
  "org.au",
  "edu.au",
  "co.jp",
  "ne.jp",
  "or.jp",
  "go.jp",
  "ac.jp",
  "co.kr",
  "or.kr",
  "go.kr",
  "ac.kr",
  "com.br",
  "net.br",
  "org.br",
  "com.hk",
  "com.tw",
  "com.sg",
  "co.in",
  "co.nz",
  "co.za",
  "com.mx",
  "com.ar",
  "com.tr",
  "com.ua",
  "com.pl",
])

function isRegistrableDomainCandidate(host) {
  const labels = host.split(".").filter(Boolean)
  if (labels.length < 2) return false
  if (labels.length === 2 && MULTI_LABEL_PUBLIC_SUFFIXES.has(host)) return false
  return true
}

function cookieMatchesDomain(cookieDomain, domain) {
  if (!domain) return true
  const normalized = String(cookieDomain ?? "")
    .toLowerCase()
    .replace(/^\./, "")
  return normalized === domain || normalized.endsWith(`.${domain}`)
}

/**
 * Matches cookies applicable when signing out of `domain` (F18): exact host,
 * subdomains of `domain`, AND applicable parent-domain cookies (e.g.
 * `.github.com` when signing out of `www.github.com`) whose domain is a valid
 * registrable site boundary, never a TLD or public suffix.
 */
function registrableParentDomains(domain) {
  const labels = domain.split(".").filter(Boolean)
  const parents = []
  for (let i = 1; i < labels.length; i += 1) {
    const candidate = labels.slice(i).join(".")
    if (isRegistrableDomainCandidate(candidate)) parents.push(candidate)
  }
  return parents
}

function cookieMatchesClearDomain(cookieDomain, domain) {
  if (!domain) return true
  if (cookieMatchesDomain(cookieDomain, domain)) return true
  const normalized = String(cookieDomain ?? "")
    .toLowerCase()
    .replace(/^\./, "")
  if (!normalized || !isRegistrableDomainCandidate(normalized)) return false
  return domain.endsWith(`.${normalized}`)
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function normalizeSameSite(value, secure) {
  const lower = String(value ?? "").toLowerCase()
  if (lower === "strict") return "Strict"
  if (lower === "lax") return "Lax"
  if (lower === "none" || lower === "no_restriction") return secure ? "None" : "Lax"
  return undefined
}

function normalizeCookie(raw) {
  if (!raw || typeof raw.name !== "string" || typeof raw.value !== "string") {
    throw new RemoteBrowserError("browser_cookie_invalid", "Cookie name and value are required")
  }
  const domain = typeof raw.domain === "string" ? raw.domain.trim() : ""
  if (!domain) throw new RemoteBrowserError("browser_cookie_invalid", "Cookie domain is required")
  const secure = raw.secure === true
  const expires = Number(raw.expires)
  const sameSite = normalizeSameSite(raw.sameSite, secure)
  return {
    name: raw.name,
    value: raw.value,
    domain,
    path: typeof raw.path === "string" && raw.path.startsWith("/") ? raw.path : "/",
    expires: Number.isFinite(expires) && expires > 0 ? expires : -1,
    secure,
    httpOnly: raw.httpOnly === true,
    ...(sameSite ? { sameSite } : {}),
  }
}

function cookieMetadata(cookie) {
  return {
    name: cookie.name,
    domain: cookie.domain,
    path: cookie.path,
    expires: cookie.expires,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
  }
}

function storageArea(area) {
  if (area !== "local" && area !== "session") {
    throw new RemoteBrowserError("browser_storage_invalid", "Storage area must be local or session")
  }
  return area
}

function finiteInRange(value, min, max, field) {
  if (value === undefined || value === null) return undefined
  const number = Number(value)
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new RemoteBrowserError("browser_option_invalid", `${field} is out of range`)
  }
  return number
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function overlayUnavailable() {
  return new RemoteBrowserError(
    "browser_feature_unsupported",
    "The page has not loaded Cognia's page helpers yet"
  )
}

/** The `paneId` a local page's picks carry (the embedded webview stamps its label). */
function selectionPaneId(pageId) {
  return `local:${pageId}`
}

function selectionResult(build) {
  try {
    return build()
  } catch (error) {
    if (error instanceof SelectionError) {
      throw new RemoteBrowserError("browser_selection_invalid", error.message, { cause: error })
    }
    throw error
  }
}

function frameOrigin(frame) {
  try {
    const origin = new URL(frame.url()).origin
    return origin === "null" ? null : origin
  } catch {
    return null
  }
}

/**
 * Loopback origins (127.0.0.0/8, ::1, localhost, *.localhost): the only
 * origins whose web-storage values a local session hands back.
 */
export function isLoopbackOrigin(origin) {
  let hostname
  try {
    hostname = new URL(origin).hostname.toLowerCase()
  } catch {
    return false
  }
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true
  if (hostname === "[::1]") return true
  const octets = hostname.split(".")
  return (
    octets.length === 4 &&
    octets[0] === "127" &&
    octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
  )
}

/**
 * Marker file in a persistent profile's directory recording that imported
 * cookies were injected into it. Chromium keeps those cookies across
 * sessions, so every later session on the profile withholds response bodies
 * until an unscoped `browser.cookies.clear` removes the marker.
 */
export const COOKIES_IMPORTED_MARKER = ".cognia-cookies-imported"

export class RemoteChromiumService {
  constructor({
    chromium,
    overlayScript,
    automationCoreScript = "",
    workspaceRoot,
    profilesRoot,
    fileBridge,
    mode = "cloud",
    onEvent = () => undefined,
    devices = {},
    stagingRoot,
    defaultDownloadsDir = path.join(os.homedir(), "Downloads"),
    localPolicyFactory = (options) => new LocalNetworkPolicy(options),
    userChromeConnectTimeoutMs = 120_000,
    screencastTeardownTimeoutMs = 500,
    screencastResizeDebounceMs = 200,
    screencastAdaptiveQuality = mode === "cloud",
    screencastBurstBytes = 140 * 1024,
    screencastBurstWindowMs = 100,
    screencastQualitySettleMs = 250,
    eventDebounceMs = 50,
    createId = () => crypto.randomUUID(),
    networkPolicyFactory = () => new NetworkPolicy(),
    maxSessions = 3,
    maxPages = 8,
    idleTimeoutMs = 30 * 60 * 1000,
    maxLifetimeMs = 8 * 60 * 60 * 1000,
    reaperIntervalMs = 60 * 1000,
    warmPoolSize = 0,
    warmPoolTtlMs = 5 * 60 * 1000,
    now = () => Date.now(),
    viewport = { width: 1280, height: 720 },
  }) {
    if (mode !== "cloud" && mode !== "local") throw new Error("browser service mode is invalid")
    this.mode = mode
    this.chromium = chromium
    this.overlayScript = overlayScript
    this.automationCoreScript = automationCoreScript
    this.overlayInitScript = [OVERLAY_TRANSPORT_SCRIPT, automationCoreScript, overlayScript]
      .filter(Boolean)
      .join("\n")
    this.workspaceRoot = workspaceRoot ? path.resolve(workspaceRoot) : null
    this.profilesRoot = path.resolve(profilesRoot)
    this.stagingRoot = path.resolve(
      stagingRoot ?? path.join(path.dirname(this.profilesRoot), ".download-staging")
    )
    this.defaultDownloadsDir = defaultDownloadsDir
    this.fileBridge = fileBridge ?? null
    if (mode === "cloud" && !this.fileBridge) {
      throw new Error("cloud browser service requires a workspace file bridge")
    }
    this.onEvent = onEvent
    this.eventListeners = new Set()
    // A delayed ACK must not match a capture in a recreated session id.
    this.frameSequence = 0
    this.devices = devices
    this.localPolicyFactory = localPolicyFactory
    this.userChromeConnectTimeoutMs = userChromeConnectTimeoutMs
    this.screencastTeardownTimeoutMs = screencastTeardownTimeoutMs
    this.screencastResizeDebounceMs = screencastResizeDebounceMs
    this.screencastAdaptiveQuality = Boolean(screencastAdaptiveQuality)
    this.screencastBurstBytes = screencastBurstBytes
    this.screencastBurstWindowMs = screencastBurstWindowMs
    this.screencastQualitySettleMs = screencastQualitySettleMs
    this.eventDebounceMs = eventDebounceMs
    this.createId = createId
    this.networkPolicyFactory = networkPolicyFactory
    this.maxSessions = maxSessions
    this.maxPages = maxPages
    this.idleTimeoutMs = idleTimeoutMs
    this.maxLifetimeMs = maxLifetimeMs
    this.now = now
    this.viewport = {
      width: Math.min(viewport.width, 1600),
      height: Math.min(viewport.height, 1200),
    }
    this.sessions = new Map()
    this.pendingCreations = new Map()
    this.profileOwners = new Map()
    this.references = new Map()
    this.refNamespaceSeq = 0
    this.loginRefs = new Map()
    this.shuttingDown = false
    this.pendingLaunches = new Set()
    this.warmPool = new WarmBrowserPool({
      maxSize: mode === "cloud" ? warmPoolSize : 0,
      ttlMs: warmPoolTtlMs,
      now: this.now,
    })
    this.reaper = setInterval(() => void this.reapExpired(), reaperIntervalMs)
    this.reaper.unref?.()
  }

  subscribeEvents(listener) {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  emit(event) {
    const envelope = { kind: "browser.event", ...event }
    for (const listener of [this.onEvent, ...this.eventListeners]) {
      try {
        listener(envelope)
      } catch {
        // A failing event sink must never block other sinks or browser cleanup.
      }
    }
  }

  newSessionRecord(fields) {
    const createdAt = this.now()
    return {
      kind: "cloud",
      controlEpoch: 0,
      controlledOperations: new Set(),
      profileId: null,
      proxy: null,
      proxyConfig: null,
      grants: [],
      browser: null,
      ownsBrowser: false,
      context: null,
      pages: new Map(),
      inventoryRevision: 0,
      pageIds: new WeakMap(),
      activePageId: null,
      requests: new Map(),
      requestSeq: 0,
      blockedDomains: new Set(),
      lastBlockedError: null,
      screencast: null,
      screencastRequest: null,
      screencastResizeTimer: null,
      _humanKeyboardInputAll: false,
      humanKeyboardInputPages: new Set(),
      get humanKeyboardInputOccurred() {
        return this._humanKeyboardInputAll || this.humanKeyboardInputPages.size > 0
      },
      set humanKeyboardInputOccurred(value) {
        this._humanKeyboardInputAll = Boolean(value)
        if (!value) {
          this.humanKeyboardInputPages.clear()
          for (const rec of this.pages.values()) {
            rec.humanTyped = false
            rec.credentialFilled = false
          }
        }
      },
      // Set once imported cookies were injected (browser.cookies.set), or at
      // launch when the profile carries the imported-cookies marker: every
      // response may be authenticated with the user's real credentials.
      cookiesImported: false,
      // Local mode: the page's file chooser waiting for the user's staged
      // files (`filechooser.opened` → `browser.filechooser.set`).
      pendingFileChooser: null,
      // Actions that address no existing page yet (`browser.page.create`).
      // Every page record carries its own lane (`newActionLane`).
      actionLane: newActionLane(),
      pageOpenTail: Promise.resolve(),
      pendingPageOpens: 0,
      closing: false,
      restarting: false,
      pagesChangedTimer: null,
      downloads: null,
      downloadCdp: null,
      browserCdp: null,
      targetIds: new Set(),
      pageTargetIds: new WeakMap(),
      recentCredentials: new Map(),
      uploadRoots: null,
      // ADR-0239 phase 2b: what agent actions submit, observed or held until
      // the host decides (`browser.submission.*`). Off until the host
      // configures it. A cloud session's context route already sees every
      // request; a local session routes its own context once it is on, and a
      // user-chrome session each of its own pages.
      submissions: new SubmissionGuard({ now: this.now, createId: this.createId }),
      submissionRoutes: false,
      submissionSockets: false,
      createdAt,
      lastActivityAt: createdAt,
      ...fields,
    }
  }

  /** Defense in depth at the runtime control boundary, before page targeting. */
  assertSessionOperation(sessionId, op, payload) {
    const session = this.sessions.get(sessionId)
    if (
      session?.purpose === "document-viewer" &&
      (!DOCUMENT_VIEWER_OPS.includes(op) ||
        (op === "browser.emulate" && !isViewerViewportPayload(payload)))
    ) {
      throw new RemoteBrowserError(
        DOCUMENT_VIEWER_OP_REFUSED,
        `${op} is unavailable in a document viewer`
      )
    }
  }

  /**
   * Validate the local-only `session.create` fields. Cloud mode refuses every
   * one of them with `browser_local_option_unsupported`: a shared cloud
   * runtime must never read host paths, load extensions, or attach to an
   * arbitrary DevTools endpoint.
   */
  parseLocalOptions(options) {
    const present = LOCAL_SESSION_FIELDS.filter((field) => options[field] !== undefined)
    if (this.mode !== "local") {
      if (present.length > 0) {
        throw new RemoteBrowserError(
          "browser_local_option_unsupported",
          `Session options are only available in local mode: ${present.join(", ")}`
        )
      }
      return null
    }
    const kind = options.kind ?? "local"
    if (kind !== "local" && kind !== "user-chrome") throw invalidOption("kind is invalid")
    const viewer = options.purpose === "document-viewer"
    if (options.purpose !== undefined && !viewer) throw invalidOption("purpose is invalid")
    if (viewer && kind !== "local") {
      throw new RemoteBrowserError(
        "browser_document_viewer_kind_refused",
        "Document viewers require local Chromium"
      )
    }
    for (const field of ["disableExtensions", "captureCredentials", "injectOverlay"]) {
      if (options[field] !== undefined && typeof options[field] !== "boolean") {
        throw invalidOption(`${field} must be a boolean`)
      }
    }
    if (
      viewer &&
      (options.disableExtensions === false ||
        options.captureCredentials === true ||
        options.injectOverlay === true)
    ) {
      throw invalidOption("Document viewer isolation cannot be disabled")
    }
    if (options.headless !== undefined && typeof options.headless !== "boolean") {
      throw invalidOption("headless must be a boolean")
    }
    if (options.allowFileUrls !== undefined && typeof options.allowFileUrls !== "boolean") {
      throw invalidOption("allowFileUrls must be a boolean")
    }
    let executablePath = null
    if (options.executablePath !== undefined) {
      if (kind !== "local") throw invalidOption("executablePath is only valid for local sessions")
      if (typeof options.executablePath !== "string" || !path.isAbsolute(options.executablePath)) {
        throw invalidOption("executablePath must be an absolute path")
      }
      executablePath = path.resolve(options.executablePath)
    }
    const extensionPaths = absolutePathList(options.extensionPaths, "extensionPaths", {
      max: MAX_EXTENSIONS,
      forbidComma: true,
    })
    const disableExtensions = options.disableExtensions ?? viewer
    if (disableExtensions && extensionPaths.length > 0) {
      throw invalidOption("Extension-disabled sessions cannot load extensions")
    }
    if (kind === "user-chrome" && extensionPaths.length > 0) {
      throw new RemoteBrowserError(
        "extensions_unsupported_backend",
        "The user's Chrome keeps its own extensions"
      )
    }
    let cdpEndpoint = null
    if (kind === "user-chrome") {
      if (typeof options.cdpEndpoint !== "string") {
        throw new RemoteBrowserError(
          "browser_cdp_endpoint_invalid",
          "A user-chrome session needs a CDP endpoint"
        )
      }
      cdpEndpoint = assertLoopbackCdpEndpoint(options.cdpEndpoint)
    } else if (options.cdpEndpoint !== undefined) {
      throw invalidOption("cdpEndpoint is only valid for user-chrome sessions")
    }
    // Chromium's screencast captures the compositor surface, whose density is
    // fixed at launch; CDP device-metrics emulation only changes what the page
    // sees (`devicePixelRatio`), never the captured pixels. A Retina pane
    // therefore needs Chromium launched at that density.
    let renderScale = 1
    if (options.deviceScaleFactor !== undefined) {
      if (kind !== "local")
        throw invalidOption("deviceScaleFactor is only valid for local sessions")
      const scale = options.deviceScaleFactor
      if (typeof scale !== "number" || !Number.isFinite(scale) || scale < 1 || scale > 4) {
        throw invalidOption("deviceScaleFactor must be between 1 and 4")
      }
      renderScale = scale
    }
    let downloadsDir = this.defaultDownloadsDir
    if (options.downloadsDir !== undefined) {
      if (typeof options.downloadsDir !== "string" || !path.isAbsolute(options.downloadsDir)) {
        throw invalidOption("downloadsDir must be an absolute path")
      }
      downloadsDir = path.resolve(options.downloadsDir)
    }
    return {
      kind,
      purpose: options.purpose ?? null,
      disableExtensions,
      captureCredentials: options.captureCredentials ?? !viewer,
      injectOverlay: options.injectOverlay ?? !viewer,
      headless: options.headless ?? true,
      executablePath,
      extensionPaths,
      cdpEndpoint,
      downloadsDir,
      uploadRoots: absolutePathList(options.uploadRoots, "uploadRoots"),
      allowFileUrls: options.allowFileUrls ?? false,
      viewport: clampViewport(options.viewport, this.viewport),
      renderScale,
    }
  }

  cloudLaunchKey(resolverRules, proxy) {
    return crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          resolverRules: String(resolverRules ?? ""),
          proxy: proxy
            ? {
                server: proxy.server,
                bypass: proxy.bypass ?? "",
                username: proxy.username ?? "",
                password: proxy.password ?? "",
              }
            : null,
        })
      )
      .digest("hex")
      .slice(0, 16)
  }

  cloudLaunchOptions(resolverRules, proxy) {
    return {
      headless: true,
      args: [
        `--host-resolver-rules=${resolverRules}`,
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
      ],
      ...(proxy ? { proxy } : {}),
    }
  }

  /** Pre-warm one standby Chromium for default empty-grant cloud sessions. */
  async prewarmDefault(proxyInput = null) {
    if (this.mode !== "cloud" || this.shuttingDown || this.warmPool.maxSize <= 0) return false
    const proxy = normalizeProxyConfig(proxyInput)
    const policy = this.networkPolicyFactory()
    const resolverRules = await policy.resolverRules([], proxy)
    const launchOptions = this.cloudLaunchOptions(resolverRules, proxy)
    const key = this.cloudLaunchKey(resolverRules, proxy)
    return this.warmPool.prewarm(key, () => this.chromium.launch(launchOptions))
  }

  warmPoolStats() {
    return this.warmPool.stats()
  }

  async createSession(options = {}) {
    const { id, profileId = null, grants = [], proxy: rawProxy = null } = options
    if (typeof id !== "string" || !id) throw invalidOption("Session id is required")
    this.assertNotShuttingDown()
    if (profileId !== null) assertProfileId(profileId)
    const proxy = normalizeProxyConfig(rawProxy)
    const local = this.parseLocalOptions(options)
    if (isDocumentViewerProfile(profileId) && options.purpose !== "document-viewer") {
      throw new RemoteBrowserError(
        "browser_profile_reserved",
        "The document viewer profile is reserved"
      )
    }
    if (local) return this.createLocalSession({ id, profileId, grants, proxy, ...local })

    await this.fileBridge.ready
    // Wait out every creation of this id already in flight (a later caller may
    // have queued behind an earlier one), then decide against the outcome.
    for (let pending = this.pendingCreations.get(id); pending;) {
      await pending
      pending = this.pendingCreations.get(id)
    }
    this.assertNotShuttingDown()
    if (this.sessions.has(id)) {
      const existing = this.requireSession(id)
      // Repeated gateway ensures retain the actual running policy and profile.
      // New grants are applied only after an explicit close/create reconnect.
      if (options.reuseExisting === true && existing.profileId === profileId) {
        return this.summary(id)
      }
      throw new RemoteBrowserError("browser_session_exists", "Session exists")
    }
    const creation = this.createCloudSession({ id, profileId, grants, proxy })
    this.pendingCreations.set(id, creation)
    try {
      return await creation
    } finally {
      this.pendingCreations.delete(id)
    }
  }

  /**
   * Sessions that hold a slot of `maxSessions`: the registered ones plus cloud
   * creations still launching (registered only once Chromium is up). Counting
   * the in-flight ones is what keeps two concurrent creates from both passing
   * a quota of one.
   */
  reservedSessionCount() {
    let count = this.sessions.size
    for (const pendingId of this.pendingCreations.keys()) {
      if (!this.sessions.has(pendingId)) count += 1
    }
    return count
  }

  // Runs synchronously up to its first await, and `createSession` registers
  // the returned promise in `pendingCreations` right after: the quota check
  // and the profile reservation below are therefore atomic with respect to
  // every other create.
  async createCloudSession({ id, profileId, grants, proxy = null }) {
    if (this.reservedSessionCount() >= this.maxSessions) {
      throw new RemoteBrowserError("browser_session_quota_exceeded", "Session quota exceeded")
    }
    if (profileId) {
      assertProfileId(profileId)
      if (this.profileOwners.has(profileId)) {
        throw new RemoteBrowserError("browser_profile_in_use", "Browser profile is in use")
      }
      this.profileOwners.set(profileId, id)
    }
    const releaseProfile = () => {
      if (profileId && this.profileOwners.get(profileId) === id && !this.sessions.has(id)) {
        this.profileOwners.delete(profileId)
      }
    }

    let policy
    let resolverRules
    try {
      policy = this.networkPolicyFactory()
      resolverRules = await policy.resolverRules(grants, proxy)
    } catch (error) {
      releaseProfile()
      throw error
    }
    const browserLaunchOptions = this.cloudLaunchOptions(resolverRules, proxy)
    const contextOptions = { viewport: this.viewport, acceptDownloads: true }
    let browser = null
    let context
    try {
      if (profileId) {
        const profilePath = path.join(this.profilesRoot, profileId)
        await fs.mkdir(profilePath, { recursive: true, mode: 0o700 })
        context = await this.chromium.launchPersistentContext(profilePath, {
          ...browserLaunchOptions,
          ...contextOptions,
        })
      } else {
        const launchKey = this.cloudLaunchKey(resolverRules, proxy)
        browser = await this.warmPool.acquire(launchKey, () =>
          this.chromium.launch(browserLaunchOptions)
        )
        context = await browser.newContext(contextOptions)
      }
      // Shutdown began while Chromium was starting: `closeAll` waits for this
      // creation, which must close what it launched rather than register it.
      this.assertNotShuttingDown()
    } catch (error) {
      await context?.close().catch(() => undefined)
      await browser?.close().catch(() => undefined)
      releaseProfile()
      if (!this.sessions.has(id)) {
        this.emit({ type: "session.closed", sessionId: id, reason: "creation_failed" })
      }
      throw error
    }

    const session = this.newSessionRecord({
      id,
      profileId,
      proxy: redactProxyConfig(proxy),
      grants: [...grants],
      policy,
      browser,
      ownsBrowser: Boolean(browser),
      context,
    })
    this.sessions.set(id, session)
    try {
      await context.addInitScript(this.overlayInitScript)
      await context.route("**/*", async (route) => this.authorizeRoute(session, route))
      context.on("page", (page) => this.onContextPage(session, page))
      context.on("close", () => {
        void this.handleConnectionClosed(session).catch(() => undefined)
      })
      browser?.on?.("disconnected", () => {
        void this.handleConnectionClosed(session).catch(() => undefined)
      })
      const firstPage = await context.newPage()
      this.registerPage(session, firstPage)
      // `closeAll` may have taken its session snapshot before this session was
      // registered; the creation closes it itself.
      this.assertNotShuttingDown()
    } catch (error) {
      await this.closeSession(id, "creation_failed").catch(() => undefined)
      throw error
    }
    return this.summary(id)
  }

  async createLocalSession({ id, profileId, grants, ...local }) {
    const viewer = local.purpose === "document-viewer"
    if (
      viewer &&
      profileId !== null &&
      profileId !== undefined &&
      profileId !== DOCUMENT_VIEWER_PROFILE
    ) {
      throw new RemoteBrowserError(
        "browser_document_viewer_profile_mismatch",
        "Document viewers require the reserved profile"
      )
    }
    if (!viewer && isDocumentViewerProfile(profileId)) {
      throw new RemoteBrowserError(
        "browser_profile_reserved",
        "The document viewer profile is reserved"
      )
    }
    if (this.sessions.has(id) || this.pendingCreations.has(id))
      throw new RemoteBrowserError("browser_session_exists", "Session exists")
    if (this.reservedSessionCount() >= this.maxSessions) {
      throw new RemoteBrowserError("browser_session_quota_exceeded", "Session quota exceeded")
    }
    const effectiveProfile =
      local.kind === "local" ? (viewer ? DOCUMENT_VIEWER_PROFILE : (profileId ?? "default")) : null
    if (effectiveProfile) {
      assertProfileId(effectiveProfile)
      if (this.profileOwners.has(effectiveProfile)) {
        throw new RemoteBrowserError("browser_profile_in_use", "Browser profile is in use")
      }
    }
    const session = this.newSessionRecord({
      id,
      profileId: effectiveProfile,
      proxy: redactProxyConfig(local.proxy ?? null),
      proxyConfig: local.proxy ?? null,
      grants: Array.isArray(grants) ? [...grants] : [],
      kind: local.kind,
      purpose: local.purpose,
      disableExtensions: local.disableExtensions,
      captureCredentials: local.captureCredentials,
      injectOverlay: local.injectOverlay,
      headless: local.headless,
      executablePath: local.executablePath,
      extensionPaths: local.extensionPaths,
      downloadsDir: local.downloadsDir,
      uploadRoots: local.uploadRoots,
      allowFileUrls: local.allowFileUrls,
      viewport: local.viewport,
      renderScale: local.renderScale,
      policy: this.localPolicyFactory({
        allowFileUrls: local.allowFileUrls,
        allowExtensionUrls: local.kind === "local" && !local.disableExtensions,
      }),
    })
    session.downloads = new LocalDownloadTracker({
      sessionId: id,
      backend: local.kind === "local" ? "local-chromium" : "user-chrome",
      downloadsDir: local.downloadsDir,
      createId: this.createId,
      now: this.now,
      publish: (event) => this.emit(event),
      cancelByGuid: (guid) => session.downloadCdp?.send("Browser.cancelDownload", { guid }),
    })
    this.sessions.set(id, session)
    if (effectiveProfile) this.profileOwners.set(effectiveProfile, id)
    const launch = (async () => {
      try {
        if (local.kind === "local") await this.launchLocalContext(session)
        else await this.connectUserChrome(session, local.cdpEndpoint)
        // Shutdown (or a close) raced the launch: never leave the Chromium it
        // just started running without an owner.
        this.assertNotShuttingDown()
        if (session.closing) {
          throw new RemoteBrowserError("browser_session_not_found", "Session was closed")
        }
      } catch (error) {
        session.closing = true
        clearTimeout(session.pagesChangedTimer)
        if (this.sessions.get(id) === session) {
          await this.stopScreencast(id).catch(() => undefined)
          this.invalidateSession(id)
          this.clearLoginRefs(id)
        }
        // Never close the user's own context: a failed user-chrome attach only
        // disconnects. Keep ownership until cleanup ends so a new session
        // cannot race the old generation's lifecycle notification.
        if (session.kind === "user-chrome") await session.browser?.close().catch(() => undefined)
        else await session.context?.close().catch(() => undefined)
        if (this.sessions.get(id) === session) {
          this.sessions.delete(id)
          if (effectiveProfile && this.profileOwners.get(effectiveProfile) === id) {
            this.profileOwners.delete(effectiveProfile)
          }
          this.emit({ type: "session.closed", sessionId: id, reason: "creation_failed" })
        }
        throw error
      }
    })()
    this.pendingLaunches.add(launch)
    try {
      await launch
    } finally {
      this.pendingLaunches.delete(launch)
    }
    return this.summary(id)
  }

  /**
   * Launch Chromium on the session's persistent profile: the build the host
   * named, or the one Playwright's own registry resolves. The full Chromium
   * build (`channel: "chromium"`) runs MV3 extensions in both headed and
   * new-headless mode; Playwright's default `--disable-extensions` is dropped
   * so `--load-extension` takes effect.
   */
  async launchLocalContext(session) {
    const profilePath = path.join(this.profilesRoot, session.profileId)
    await fs.mkdir(profilePath, { recursive: true, mode: 0o700 })
    if (await this.profileHasImportedCookies(session)) session.cookiesImported = true
    await fs.mkdir(this.stagingRoot, { recursive: true, mode: 0o700 })
    await fs.mkdir(session.downloadsDir, { recursive: true })
    const args = ["--no-first-run", "--no-default-browser-check"]
    const proxyRule = await proxyResolverRule(session.proxyConfig)
    if (proxyRule) args.push(`--host-resolver-rules=${proxyRule}`)
    if (session.renderScale > 1) args.push(`--force-device-scale-factor=${session.renderScale}`)
    if (!session.disableExtensions && session.extensionPaths.length > 0) {
      const list = session.extensionPaths.join(",")
      args.push(`--disable-extensions-except=${list}`, `--load-extension=${list}`)
    }
    const context = await this.chromium.launchPersistentContext(profilePath, {
      channel: "chromium",
      ...(session.executablePath ? { executablePath: session.executablePath } : {}),
      headless: session.headless,
      args,
      ...(session.disableExtensions ? {} : { ignoreDefaultArgs: ["--disable-extensions"] }),
      acceptDownloads: true,
      downloadsPath: this.stagingRoot,
      viewport: session.viewport,
      ...(session.proxyConfig ? { proxy: session.proxyConfig } : {}),
    })
    session.context = context
    session.browser = typeof context.browser === "function" ? context.browser() : null
    session.ownsBrowser = false
    // Shutdown began while Chromium was starting: bail out so the caller
    // closes this context instead of wiring it up.
    this.assertNotShuttingDown()
    if (session.injectOverlay) {
      await context.addInitScript(this.overlayInitScript)
      await context.exposeBinding(SELECTION_SIGNAL_BINDING, (source, payload) =>
        this.onSelectionSignal(session, source, payload)
      )
    }
    if (session.captureCredentials) {
      await context.exposeBinding(CREDENTIAL_BINDING, (source, payload) =>
        this.onCredentialSubmitted(session, source, payload)
      )
      await context.addInitScript(CREDENTIAL_CAPTURE_SCRIPT)
    }
    context.on("page", (page) => this.onContextPage(session, page))
    context.on("close", () => {
      if (session.context !== context) return
      void this.handleConnectionClosed(session).catch(() => undefined)
    })
    await this.attachDownloadEvents(session, {
      behavior: "allowAndName",
      downloadPath: this.stagingRoot,
      eventsEnabled: true,
    })
    // A relaunched context starts without the submission route.
    if (session.submissionRoutes) await this.routeContextSubmissions(session, context)
    const existing = typeof context.pages === "function" ? context.pages() : []
    for (const page of existing) this.registerPage(session, page)
    if (session.pages.size === 0) this.registerPage(session, await context.newPage())
  }

  /**
   * Attach to the user's running Chrome through its consent-gated remote
   * debugging endpoint. Agent tabs open in a dedicated window of the user's
   * default context; only those tabs (and popups they open) belong to the
   * session. Closing the session disconnects and never closes the browser.
   */
  async connectUserChrome(session, cdpEndpoint) {
    let browser
    try {
      browser = await this.chromium.connectOverCDP(cdpEndpoint, {
        timeout: this.userChromeConnectTimeoutMs,
      })
    } catch (error) {
      throw new RemoteBrowserError(
        "browser_user_chrome_connect_failed",
        error instanceof Error ? error.message : String(error),
        { cause: error }
      )
    }
    const context = browser.contexts()[0]
    if (!context) {
      await browser.close().catch(() => undefined)
      throw new RemoteBrowserError(
        "browser_user_chrome_connect_failed",
        "The user's browser exposes no default context"
      )
    }
    session.browser = browser
    session.ownsBrowser = false
    session.context = context
    session.browserCdp = await browser.newBrowserCDPSession()
    browser.on?.("disconnected", () => {
      void this.handleConnectionClosed(session).catch(() => undefined)
    })
    context.on("page", (page) => {
      void this.adoptUserChromePopup(session, page).catch(() => undefined)
    })
    await this.attachDownloadEvents(session, { behavior: "default", eventsEnabled: true })
    await this.openUserChromeTab(session, { newWindow: true })
  }

  async attachDownloadEvents(session, behavior) {
    const browser = session.browser
    if (!browser || typeof browser.newBrowserCDPSession !== "function") return
    try {
      const cdp = await browser.newBrowserCDPSession()
      cdp.on("Browser.downloadWillBegin", (event) => {
        if (session.kind === "user-chrome" && !session.targetIds.has(event.frameId)) return
        session.downloads.onWillBegin(event)
      })
      cdp.on("Browser.downloadProgress", (event) => session.downloads.onProgress(event))
      await cdp.send("Browser.setDownloadBehavior", behavior)
      session.downloadCdp = cdp
    } catch {
      // Progress is best-effort: Playwright still reports completion for
      // launched Chromium, and user-chrome downloads stay in the user's Chrome.
    }
  }

  async pageTargetId(session, page) {
    const cached = session.pageTargetIds.get(page)
    if (cached) return cached
    const cdp = await session.context.newCDPSession(page)
    try {
      const { targetInfo } = await cdp.send("Target.getTargetInfo")
      session.pageTargetIds.set(page, targetInfo.targetId)
      return targetInfo.targetId
    } finally {
      await cdp.detach().catch(() => undefined)
    }
  }

  async waitForTargetPage(session, targetId, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      for (const page of session.context.pages()) {
        const pageTarget = await this.pageTargetId(session, page).catch(() => null)
        if (pageTarget === targetId) return page
      }
      if (Date.now() > deadline) {
        throw new RemoteBrowserError("browser_page_not_found", "The new tab did not appear")
      }
      await delay(25)
    }
  }

  async openUserChromeTab(session, { newWindow }) {
    const cdp = session.browserCdp
    if (!newWindow) {
      const anchor = session.targetIds.values().next().value
      if (anchor)
        await cdp.send("Target.activateTarget", { targetId: anchor }).catch(() => undefined)
    }
    const { targetId } = await cdp.send("Target.createTarget", {
      url: "about:blank",
      ...(newWindow ? { newWindow: true } : {}),
    })
    session.targetIds.add(targetId)
    const page = await this.waitForTargetPage(session, targetId)
    await page.addInitScript(this.overlayInitScript)
    await this.exposeSelectionSignal(session, page)
    const pageId = this.registerPage(session, page)
    if (!pageId) throw new RemoteBrowserError("browser_page_quota_exceeded", "Page quota exceeded")
    return { page, pageId }
  }

  async adoptUserChromePopup(session, page) {
    if (session.pageIds.get(page)) return
    const opener = typeof page.opener === "function" ? await page.opener() : null
    const openerId = opener ? session.pageIds.get(opener) : undefined
    if (!openerId) return
    const targetId = await this.pageTargetId(session, page).catch(() => null)
    if (targetId) session.targetIds.add(targetId)
    await page.addInitScript(this.overlayInitScript)
    await this.exposeSelectionSignal(session, page)
    const pageId = this.registerPage(session, page)
    if (pageId) await this.linkOpener(session, pageId, openerId)
  }

  /** A page the browser context opened: register it, then find out who opened it. */
  onContextPage(session, page) {
    const pageId = this.registerPage(session, page)
    if (!pageId) return
    void this.adoptOpener(session, page, pageId).catch(() => undefined)
  }

  async adoptOpener(session, page, pageId) {
    const opener = typeof page.opener === "function" ? await page.opener() : null
    const openerId = opener ? session.pageIds.get(opener) : undefined
    if (openerId) await this.linkOpener(session, pageId, openerId)
  }

  /**
   * Record that `openerId` opened `pageId` (reported as `openerId`, so a
   * client can give the popup to whoever owns its opener), and bring the
   * popup forward when its opener was the page in front — what a browser does
   * when the tab you are using opens a window.
   */
  async linkOpener(session, pageId, openerId) {
    const record = session.pages.get(pageId)
    if (!record || pageId === openerId) return
    record.openerPageId = openerId
    this.schedulePagesChanged(session)
    if (session.activePageId === openerId) await this.setActivePage(session, pageId)
  }

  /**
   * Put `pageId` in front: the page unaddressed operations act on and the one
   * the screencast shows. The screencast follows here — it is attached to one
   * page, so switching tabs without moving it kept streaming the old tab.
   */
  async setActivePage(session, pageId) {
    if (!session.pages.has(pageId)) {
      throw new RemoteBrowserError("browser_page_not_found", "Page not found")
    }
    if (session.activePageId !== pageId) {
      session.activePageId = pageId
      session.inventoryRevision++
      this.schedulePagesChanged(session)
    }
    await this.retargetScreencast(session)
  }

  /**
   * Re-attach a running screencast to the page in front, if it is on another
   * one. Serialized per session: two quick tab switches must not leave two
   * screencasts attached, or the last one detached.
   */
  retargetScreencast(session) {
    const run = async () => {
      const request = session.screencastRequest
      if (!request || session.closing || session.restarting) return
      if (session.screencast?.pageId === session.activePageId) return
      if (session.screencast) await this.stopScreencast(session.id).catch(() => undefined)
      if (!session.activePageId || session.screencastRequest !== request) return
      await this.startScreencast(session.id, request.onFrame, { quality: request.quality })
    }
    session.screencastRetarget = (session.screencastRetarget ?? Promise.resolve())
      .then(run)
      .catch(() => undefined)
    return session.screencastRetarget
  }

  onCredentialSubmitted(session, source, payload) {
    if (this.mode !== "local" || session.kind !== "local" || session.closing) return
    if (session.captureCredentials === false || session.purpose === "document-viewer") return
    if (!payload || typeof payload.password !== "string" || !payload.password) return
    if (payload.password.length > 1024) return
    const username = typeof payload.username === "string" ? payload.username.slice(0, 512) : ""
    const origin = source?.frame ? frameOrigin(source.frame) : null
    if (!origin || !/^https?:\/\//.test(origin)) return
    const signature = crypto
      .createHash("sha256")
      .update(`${origin}\u0000${username}\u0000${payload.password}`)
      .digest("hex")
    const at = this.now()
    for (const [key, seenAt] of session.recentCredentials) {
      if (at - seenAt > CREDENTIAL_DEDUPE_MS) session.recentCredentials.delete(key)
    }
    if (session.recentCredentials.has(signature)) return
    session.recentCredentials.set(signature, at)
    const pageId = source.page ? session.pageIds.get(source.page) : undefined
    this.emit({
      type: "credential.submitted",
      sessionId: session.id,
      ...(pageId ? { pageId } : {}),
      origin,
      username,
      password: payload.password,
      sensitive: true,
    })
  }

  async authorizeUrl(session, url) {
    try {
      return await session.policy.authorize(url, session.grants)
    } catch (error) {
      if (error.hostname) session.blockedDomains.add(error.hostname)
      throw error
    }
  }

  async authorizeRoute(session, route) {
    const request = route.request()
    let verdict = "allow"
    try {
      await this.authorizeUrl(session, request.url())
      verdict = await this.submissionVerdict(session, request)
      if (verdict === "allow") await route.continue()
    } catch (error) {
      session.lastBlockedError = error
      await route.abort("blockedbyclient")
      return
    }
    if (verdict === "refuse") await this.refuseSubmission(route, request).catch(() => undefined)
  }

  // ── Submission guard (ADR-0239 phase 2b) ─────────────────────────────────

  /**
   * Set what the session's agent actions do with a submission: `off`,
   * `observe` (report and send) or `hold` (report and wait for
   * `resolveSubmission`). The host sets it from the browser category's mode
   * before it acts. Holding WebSockets needs Playwright's in-page relay, so it
   * is installed only for `hold`: shadow mode must not change how a page
   * talks to its server.
   */
  async configureSubmissionGuard(sessionId, mode) {
    const session = this.requireSession(sessionId)
    assertSubmissionGuardMode(mode)
    session.submissions.configure(mode)
    if (mode !== "off") await this.installSubmissionRoutes(session)
    if (mode === "hold") await this.installSubmissionSockets(session)
    return { mode }
  }

  /**
   * The addressed page's submissions since the last drain; `waitMs` waits for
   * one while the page's window is open (see `SubmissionGuard.drain`).
   *
   * `unguarded` says the guard may not see what the page sends: a service
   * worker controls a page of the person's own Chrome, whose traffic only a
   * context route sees, and a user-chrome session routes its own pages, never
   * the person's whole browser. A page whose WebSocket was open before the
   * relay was installed (shadow mode switched to enforcement) is unguarded
   * until that socket closes: its frames are not relayed. The host then
   * decides before the action, as for an engine with no submission signal.
   */
  async drainSubmissions(sessionId, { waitMs = 0 } = {}) {
    const session = this.requireSession(sessionId)
    const { pageId, page, record } = this.activeRecord(session)
    const drained = await session.submissions.drain(pageId, waitMs)
    const unrelayed =
      session.submissions.mode === "hold" && (record.unrelayedSockets?.size ?? 0) > 0
    return {
      pageId,
      ...drained,
      unguarded: unrelayed || (await this.submissionUnguarded(session, page)),
    }
  }

  async submissionUnguarded(session, page) {
    if (session.kind !== "user-chrome" || session.submissions.mode === "off") return false
    const controlled = page
      .evaluate(() => Boolean(globalThis.navigator?.serviceWorker?.controller))
      .catch(() => false)
    // A page mid-navigation may not answer; it counts as unguarded, which
    // only makes the host decide earlier.
    const timeout = new Promise((resolve) =>
      setTimeout(() => resolve(true), SUBMISSION_PROBE_TIMEOUT_MS).unref?.()
    )
    return Promise.race([controlled, timeout])
  }

  resolveSubmission(sessionId, holdId, decision) {
    const session = this.requireSession(sessionId)
    return session.submissions.resolve(String(holdId ?? ""), decision)
  }

  async installSubmissionRoutes(session) {
    // A cloud session's context route (`authorizeRoute`) already sees every request.
    if (session.kind === "cloud" || session.submissionRoutes) return
    session.submissionRoutes = true
    if (session.kind === "local") {
      await this.routeContextSubmissions(session, session.context)
      return
    }
    await Promise.all(
      [...session.pages.entries()].map(([pageId, record]) =>
        this.routePageSubmissions(session, pageId, record.page)
      )
    )
  }

  async installSubmissionSockets(session) {
    if (session.submissionSockets) return
    session.submissionSockets = true
    // A socket already open is not relayed: until it closes, its page is
    // unguarded and the host decides before acting there.
    for (const record of session.pages.values()) {
      record.unrelayedSockets = new Set(record.openSockets ?? [])
    }
    await Promise.all(
      [...session.pages.entries()].map(([pageId, record]) =>
        this.routePageSockets(session, pageId, record.page)
      )
    )
  }

  /**
   * Route a local session's own context: only a context route sees what a
   * service worker sends, both its own requests and the page requests it
   * answers (a page route sees neither; measured in
   * `browser-service-submissions.test.mjs`).
   */
  async routeContextSubmissions(session, context) {
    await context
      ?.route("**/*", (route) => this.routeSubmission(session, route))
      .catch(() => undefined)
  }

  /**
   * Route one of a user-chrome session's pages: per page rather than per
   * context, so attaching to the person's own Chrome never intercepts their
   * other tabs. What a service worker sends is not seen; `drainSubmissions`
   * reports such a page as `unguarded`.
   */
  async routePageSubmissions(session, _pageId, page) {
    await page.route("**/*", (route) => this.routeSubmission(session, route)).catch(() => undefined)
  }

  /** One request through the guard. An allowed request falls back to any other route. */
  async routeSubmission(session, route) {
    const request = route.request()
    try {
      if ((await this.submissionVerdict(session, request)) === "refuse") {
        await this.refuseSubmission(route, request)
      } else {
        await route.fallback()
      }
    } catch {
      // The page or the request went away while it was decided.
    }
  }

  /**
   * Relay a page's WebSockets so each frame it sends in an action's window
   * waits for the host. Frames keep their order; a refused frame closes the
   * socket (1008), since dropping it silently would let the page believe it
   * was delivered. Sockets the page opened before this was installed are not
   * relayed; `drainSubmissions` reports their page as `unguarded`.
   */
  async routePageSockets(session, pageId, page) {
    if (typeof page.routeWebSocket !== "function") return
    await page
      .routeWebSocket(/.*/, (socket) => {
        const server = socket.connectToServer()
        let queue = Promise.resolve()
        socket.onMessage((message) => {
          queue = queue
            .then(async () => {
              const verdict = await this.submitFrame(session, pageId, socket.url())
              if (verdict === "allow") {
                server.send(message)
              } else {
                socket.close({ code: 1008, reason: "Blocked by the outbound policy" })
                server.close()
              }
            })
            .catch(() => undefined)
        })
      })
      .catch(() => undefined)
  }

  submitFrame(session, pageId, url) {
    const record = session.pages.get(pageId)
    const charged = session.submissions.attribute(pageId, record?.openerPageId ?? null)
    return session.submissions.submit(charged, {
      url,
      method: "WS",
      resourceType: "websocket",
      navigation: false,
    })
  }

  /** `"allow"` or `"refuse"` for one request, holding it if the guard holds. */
  async submissionVerdict(session, request) {
    if (session.submissions.mode === "off") return "allow"
    if (!isSubmissionRequest(request.method(), request.url())) return "allow"
    let page = null
    try {
      page = request.frame().page()
    } catch {
      // A worker's request names no frame.
    }
    const pageId = page ? (session.pageIds.get(page) ?? null) : null
    const record = pageId ? session.pages.get(pageId) : null
    const charged = session.submissions.attribute(pageId, record?.openerPageId ?? null)
    return session.submissions.submit(charged, {
      url: request.url(),
      method: request.method(),
      resourceType: request.resourceType(),
      navigation: request.isNavigationRequest(),
    })
  }

  /**
   * Refuse a held submission without stranding the agent: a navigation gets
   * an empty 204, which keeps the page where it was (an abort would show
   * Chromium's error page); any other request fails as a network error.
   */
  async refuseSubmission(route, request) {
    if (request.isNavigationRequest()) await route.fulfill({ status: 204, body: "" })
    else await route.abort("blockedbyclient")
  }

  /**
   * Run an agent action with its page's submission window open.
   *
   * Under `hold` the host drains and answers while the action runs. A held
   * navigation keeps Playwright waiting for it, so an answer that comes
   * quickly lets the action finish on the new document as before; one slower
   * than Playwright's own timeout must not fail an action that already
   * happened, so that timeout is not an error here, and the host waits for
   * the person and then for the page itself. Nothing here waits for a
   * person: a control request has a transport deadline, an answer does not.
   */
  async inSubmissionWindow(session, pageId, operation, { generation } = {}) {
    const guard = session.submissions
    const end = guard.beginAction(pageId)
    const heldBefore = guard.heldCount(pageId)
    try {
      let result
      try {
        result = await operation()
      } catch (error) {
        if (error?.name !== "TimeoutError" || guard.heldCount(pageId) === heldBefore) throw error
        result = { ok: true, error: null, generation }
      }
      // A submission the action caused may reach the route a moment after it returns.
      if (guard.mode === "hold") await delay(SUBMISSION_SETTLE_MS)
      return result
    } finally {
      end()
    }
  }

  schedulePagesChanged(session) {
    if (session.closing || session.restarting || session.pagesChangedTimer) return
    session.pagesChangedTimer = setTimeout(() => {
      session.pagesChangedTimer = null
      if (session.closing || !this.sessions.has(session.id)) return
      // The title reads may outlive a page creation, close or activation.
      const revision = session.inventoryRevision
      void this.pageSummaries(session)
        .then((pages) => {
          if (revision !== session.inventoryRevision || session.closing) return
          this.emit({
            type: "pages.changed",
            sessionId: session.id,
            ...(session.kind === "local" ? { inventoryRevision: revision } : {}),
            pages,
            activePageId: session.activePageId,
          })
        })
        .catch(() => undefined)
    }, this.eventDebounceMs)
    session.pagesChangedTimer.unref?.()
  }

  pageSummaries(session) {
    return Promise.all(
      [...session.pages.entries()].map(([pageId, record]) =>
        pageSummary(
          record,
          pageId,
          session.activePageId,
          session.kind === "local" ? session.inventoryRevision : undefined
        )
      )
    )
  }

  registerPage(session, page) {
    const existing = session.pageIds.get(page)
    if (existing) return existing
    if (session.pages.size >= this.maxPages) {
      void page.close()
      return null
    }
    const pageId = this.createId()
    const record = {
      page,
      navigationUrl: page.url(),
      ...(session.purpose === "document-viewer" ? { loading: false } : {}),
      // Allocate per page instance, including reopened tabs and restarted sessions.
      refNamespace: ++this.refNamespaceSeq,
      generation: 0,
      documentVersion: 0,
      cdp: null,
      emulationCdp: null,
      openerPageId: null,
      humanTyped: false,
      credentialFilled: false,
      console: [],
      network: [],
      ...newActionLane(),
    }
    session.pageIds.set(page, pageId)
    session.pages.set(pageId, record)
    session.inventoryRevision++
    // A new page takes the front only when nothing has it yet. Who else gets
    // it is decided by whoever opened the page: `createPage` (when asked to
    // activate) and a popup whose opener was in front (`adoptOpener`). A tab
    // opened for a task in the background must not swap the page the user is
    // watching.
    if (session.activePageId === null) session.activePageId = pageId
    this.schedulePagesChanged(session)
    if (session.submissionRoutes && session.kind === "user-chrome") {
      void this.routePageSubmissions(session, pageId, page)
    }
    if (session.submissionSockets) void this.routePageSockets(session, pageId, page)
    // Shadow mode watches WebSocket frames without relaying them; a relayed
    // socket (`routePageSockets`) reports through its own route.
    page.on("websocket", (socket) => {
      // Open sockets, so a relay installed later knows which predate it.
      record.openSockets ??= new Set()
      record.openSockets.add(socket)
      socket.on("close", () => {
        record.openSockets?.delete(socket)
        record.unrelayedSockets?.delete(socket)
      })
      socket.on("framesent", () => {
        if (session.submissions.mode !== "observe" || session.submissionSockets) return
        void this.submitFrame(session, pageId, socket.url())
      })
    })
    page.on("close", () => {
      session.submissions.forgetPage(pageId)
      void record.recordingWorld?.then(({ cdp }) => cdp.detach()).catch(() => undefined)
      // A beforeunload close event means the user already accepted. Do not
      // race that answer by dismissing the same dialog during page teardown.
      if (
        session.purpose === "document-viewer" &&
        record.pendingDialog?.metadata.type === "beforeunload"
      ) {
        record.pendingDialog = null
      }
      void this.dismissPendingDialog(session, pageId).catch(() => undefined)
      if (session.pendingFileChooser?.pageId === pageId) session.pendingFileChooser = null
      session.humanKeyboardInputPages.delete(pageId)
      session.pages.delete(pageId)
      session.inventoryRevision++
      this.invalidatePage(session.id, pageId)
      if (session.activePageId === pageId) {
        session.activePageId = session.pages.keys().next().value ?? null
        void this.retargetScreencast(session)
      }
      this.schedulePagesChanged(session)
    })
    // A document load starts with a main-frame navigation request; a
    // same-document navigation (`pushState`, a hash change) has none and
    // keeps its sockets. The sockets open when the request starts belong to
    // the document it replaces.
    const isDocumentRequest = (request) =>
      request.isNavigationRequest() && request.frame() === pageMainFrame(page)
    page.on("request", (request) => {
      if (!isDocumentRequest(request)) return
      if (session.purpose === "document-viewer") {
        record.loading = true
        record.loadError = null
        this.schedulePagesChanged(session)
      }
      record.pendingDocument = {
        url: urlWithoutHash(request.url()),
        sockets: new Set(record.openSockets ?? []),
        failed: false,
      }
    })
    page.on("requestfailed", (request) => {
      // Chromium may still commit an error page in its place.
      if (isDocumentRequest(request) && record.pendingDocument) record.pendingDocument.failed = true
      if (isDocumentRequest(request) && session.purpose === "document-viewer") {
        record.loading = false
        record.loadError = "navigation-failed"
        this.schedulePagesChanged(session)
      }
    })
    page.on("response", (response) => {
      // A 204 / 205 (a refused navigation is fulfilled with 204) keeps the page.
      if (isDocumentRequest(response.request()) && [204, 205].includes(response.status())) {
        record.pendingDocument = undefined
        if (session.purpose === "document-viewer") {
          record.loading = false
          this.schedulePagesChanged(session)
        }
      }
    })
    page.on("framenavigated", (frame) => {
      if (frame !== pageMainFrame(page)) return
      record.documentVersion++
      this.invalidatePage(session.id, pageId)
      record.viewerFind = null
      const url = page.url()
      const pending = record.pendingDocument
      if (
        pending &&
        (url.startsWith("chrome-error:") ||
          (!pending.failed && urlWithoutHash(url) === pending.url))
      ) {
        // A new document closed the old one's sockets, whether or not each
        // reported its close.
        for (const socket of pending.sockets) {
          record.openSockets?.delete(socket)
          record.unrelayedSockets?.delete(socket)
        }
        record.pendingDocument = undefined
      }
      if (!url.startsWith("chrome-error:")) record.navigationUrl = url
      if (record.fitToWidth) record.fitReset = true
      this.schedulePagesChanged(session)
    })
    if (session.purpose === "document-viewer") {
      page.on("load", () => {
        record.loading = false
        this.schedulePagesChanged(session)
      })
    }
    if (session.uploadRoots?.length) {
      // Local mode with upload roots (ADR-0201): a headless page has no native file dialog, so
      // the chooser is intercepted and handed to the host, which lets the
      // user pick files, stages copies under the upload root and answers
      // with `browser.filechooser.set`. A newer chooser replaces an
      // unanswered one.
      page.on("filechooser", (chooser) => {
        const chooserId = this.createId()
        const multiple = chooser.isMultiple()
        session.pendingFileChooser = { id: chooserId, chooser, pageId, multiple }
        this.emit({
          type: "filechooser.opened",
          sessionId: session.id,
          pageId,
          chooserId,
          multiple,
        })
      })
    }
    page.on("dialog", (dialog) => {
      if (record.pendingDialog) {
        void dialog.dismiss().catch(() => undefined)
        return
      }
      const pending = {
        dialog,
        pageId,
        /** The lane whose action ran into this dialog, once one claims it. */
        lane: null,
        metadata: {
          type: dialog.type(),
          message: dialog.message(),
          defaultValue: dialog.defaultValue(),
        },
      }
      record.pendingDialog = pending
      this.schedulePagesChanged(session)
      this.emit({
        type: "dialog.opened",
        sessionId: session.id,
        pageId,
        dialog: pending.metadata,
      })
      // This page's own action, or a page-less one (a tab still being
      // created) — never an action running on another tab.
      for (const resolve of [...record.dialogWaiters, ...session.actionLane.dialogWaiters]) {
        resolve(pending)
      }
    })
    page.on("console", (message) => {
      const type = message.type()
      const text = message.text()
      appendDiagnostic(record, "console", {
        level: ["log", "info", "warn", "error", "debug"].includes(type) ? type : "log",
        text: this.isPageRedacted(session, pageId) || SECRET_FIELD.test(text) ? "[REDACTED]" : text,
        ts: Date.now(),
      })
    })
    const started = new WeakMap()
    page.on("request", (request) => {
      started.set(request, Date.now())
      if (request.isNavigationRequest() && request.frame() === pageMainFrame(page)) {
        record.navigationUrl = request.url()
      }
    })
    page.on("response", (response) => {
      const request = response.request()
      const requestUrl = new URL(request.url())
      const pageRedacted = this.isPageRedacted(session, pageId)
      if (pageRedacted) {
        requestUrl.search = ""
        requestUrl.hash = ""
      }
      session.requestSeq += 1
      const requestId = `r${session.requestSeq}`
      session.requests.set(requestId, {
        request,
        response,
        pageId,
        redactedAtCapture: pageRedacted,
      })
      if (session.requests.size > MAX_TRACKED_REQUESTS) {
        session.requests.delete(session.requests.keys().next().value)
      }
      appendDiagnostic(record, "network", {
        id: requestId,
        url: requestUrl.toString(),
        method: request.method(),
        status: response.status(),
        ok: response.ok(),
        durationMs: started.has(request) ? Date.now() - started.get(request) : null,
      })
    })
    page.on("download", async (download) => {
      if (session.downloads) {
        await session.downloads.onPlaywrightDownload(download).catch(() => undefined)
        return
      }
      try {
        const downloadPath = await download.path()
        if (!downloadPath) return
        const summary =
          typeof this.fileBridge.quarantineDownloadFromPath === "function"
            ? await this.fileBridge.quarantineDownloadFromPath(
                session.id,
                download.suggestedFilename(),
                downloadPath
              )
            : await this.fileBridge.quarantineDownload(
                session.id,
                download.suggestedFilename(),
                await fs.readFile(downloadPath)
              )
        this.emit({
          type: "download.updated",
          sessionId: session.id,
          download: { ...summary, backend: "remote" },
        })
      } catch {
        // Download failures surface through the browser action/diagnostic path.
      }
    })
    return pageId
  }

  async summary(sessionId) {
    const session = this.requireSession(sessionId)
    return {
      id: session.id,
      profileId: session.profileId,
      domainGrants: [...session.grants],
      ...(session.kind === "cloud" ? {} : { kind: session.kind }),
      pages: await this.listPages(sessionId),
      activePageId: session.activePageId,
      blockedDomains: [...session.blockedDomains],
      ...(session.proxy ? { proxy: session.proxy } : {}),
    }
  }

  async listPages(sessionId) {
    const session = this.requireSession(sessionId)
    return this.pageSummaries(session)
  }

  /**
   * Bring a tab forward. A dialog pending on another tab does not stop it:
   * that dialog belongs to its own tab and stays pending there.
   */
  async activatePage(sessionId, pageId) {
    const session = this.requireSession(sessionId)
    const record = session.pages.get(pageId)
    if (!record) throw new RemoteBrowserError("browser_page_not_found", "Page not found")
    await record.page.bringToFront()
    await this.setActivePage(session, pageId)
  }

  /** Ordinary closes dismiss dialogs; human document closes preserve beforeunload. */
  async closePage(sessionId, pageId, { runBeforeUnload = false } = {}) {
    const session = this.requireSession(sessionId)
    const record = session.pages.get(pageId)
    if (!record) throw new RemoteBrowserError("browser_page_not_found", "Page not found")
    if (runBeforeUnload) {
      if (record.pendingDialog) return { closed: false, reason: "dialog-pending" }
      await record.page.close({ runBeforeUnload: true })
    } else {
      await this.dismissPendingDialog(session, pageId)
      await record.page.close()
    }
  }

  /**
   * Open a tab. `activate: false` opens it behind the page in front — a tab
   * for a task the user is not looking at — and leaves the screencast alone.
   */
  async createPage(sessionId, url = "about:blank", { activate = true } = {}) {
    const session = this.requireSession(sessionId)
    // Opens share one dialog lane. Bound the queue by the session budget and
    // recheck both capacity and control when each caller reaches the front.
    if (session.pendingPageOpens >= this.maxPages || session.pages.size >= this.maxPages) {
      throw new RemoteBrowserError("browser_page_quota_exceeded", "Page quota exceeded")
    }
    session.pendingPageOpens++
    const opening = session.pageOpenTail.then(() => this.openPage(session, url, activate))
    session.pageOpenTail = opening.then(
      () => undefined,
      () => undefined
    )
    try {
      return await opening
    } finally {
      session.pendingPageOpens--
    }
  }

  async openPage(session, url, activate) {
    checkControl(session)
    if (session.closing || session.restarting || this.sessions.get(session.id) !== session)
      throw new RemoteBrowserError("browser_session_not_found", "Session was closed")
    if (session.pages.size >= this.maxPages)
      throw new RemoteBrowserError("browser_page_quota_exceeded", "Page quota exceeded")
    if (url !== "about:blank") await this.authorizeUrl(session, url)
    return this.runActionWithDialog(
      session,
      0,
      async (signal) => {
        let page
        let pageId
        if (session.kind === "user-chrome") {
          ;({ page, pageId } = await this.openUserChromeTab(session, {
            newWindow: session.pages.size === 0,
          }))
        } else {
          page = await session.context.newPage()
          pageId = this.registerPage(session, page)
        }
        if (!pageId)
          throw new RemoteBrowserError("browser_page_quota_exceeded", "Page quota exceeded")
        try {
          signal.throwIfAborted()
          if (url !== "about:blank") await page.goto(url, { waitUntil: "domcontentloaded", signal })
          signal.throwIfAborted()
          if (activate) await this.setActivePage(session, pageId)
          this.schedulePagesChanged(session)
          const record = session.pages.get(pageId)
          const summary = await pageSummary(
            record,
            pageId,
            session.activePageId,
            session.kind === "local" ? session.inventoryRevision : undefined
          )
          signal.throwIfAborted()
          return summary
        } catch (error) {
          if (signal.aborted) await page.close().catch(() => undefined)
          throw error
        }
      },
      session.actionLane
    )
  }

  async navigate(sessionId, url) {
    const session = this.requireSession(sessionId)
    const { pageId, page, record } = this.activeRecord(session)
    const fromUrl = page.url()
    await this.authorizeUrl(session, url)
    return this.runActionWithDialog(session, record.generation, async (signal) => {
      session.lastBlockedError = null
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", signal })
      } catch (error) {
        if (session.lastBlockedError) throw session.lastBlockedError
        throw error
      }
      try {
        await session.policy.authorizeRedirect(fromUrl, page.url(), session.grants)
      } catch (error) {
        await page.evaluate(() => window.stop()).catch(() => undefined)
        throw error
      }
      this.invalidatePage(session.id, pageId)
      await this.applyZoom(session)
      return { ok: true, error: null, generation: record.generation }
    })
  }

  // The overlay replaces its own native ref map during each scan. Serialize
  // only writers on this page. Taking turns publishing results alone is too late.
  async scanReferences(session, scan) {
    const { pageId, record } = this.activeRecord(session)
    const documentVersion = record.documentVersion
    const previous = record.scan
    const { promise, resolve } = Promise.withResolvers()
    record.scan = promise
    const check = () => {
      if (
        session.pages.get(pageId) !== record ||
        record.documentVersion !== documentVersion ||
        this.sessions.get(session.id) !== session ||
        session.closing
      ) {
        throw new RemoteBrowserError("browser_stale_ref", "Page changed during reference scan")
      }
    }
    try {
      if (previous) await previous
      check()
      this.invalidatePage(session.id, pageId)
      return await scan(pageId, record, ++record.generation, check)
    } finally {
      if (record.scan === promise) record.scan = null
      resolve()
    }
  }

  async snapshot(sessionId, options = {}) {
    const session = this.requireSession(sessionId)
    return this.scanReferences(session, (pageId, record, generation, check) =>
      this.scanSnapshot(session, pageId, record, generation, check, options)
    )
  }

  async scanSnapshot(session, pageId, record, generation, check, options) {
    const sessionId = session.id
    const nodes = []
    const references = new Map()
    let url = record.page.url()
    let title
    const mainFrame = pageMainFrame(record.page)
    const snapOptsJson = JSON.stringify({
      includeText: !!options.includeText,
      ...(options.viewportOnly ? { viewportOnly: true } : {}),
    })
    let mainSeq = 0
    let childFrameIndex = 0
    let clippedAbove = 0
    let clippedBelow = 0
    let clippedTotal = 0
    let truncated = false
    const readFrame = async (frame) => {
      const isMain = frame === mainFrame
      if (!isMain && frame.isDetached?.()) return null
      try {
        const envelope = parseEnvelope(
          await frame.evaluate(
            isMain
              ? (optsJson) => window.__cogniaSnapshot(optsJson)
              : (optsJson) =>
                  typeof window.__cogniaSnapshot === "function"
                    ? window.__cogniaSnapshot(optsJson)
                    : JSON.stringify({ ok: true, error: null, snapshot: { nodes: [] } }),
            snapOptsJson
          )
        )
        if (envelope?.ok !== true || !Array.isArray(envelope.snapshot?.nodes)) {
          throw new Error(envelope?.error || "Invalid browser snapshot envelope")
        }
        return envelope.snapshot
      } catch (error) {
        if (!isMain && frame.isDetached?.()) return null
        throw new RemoteBrowserError(
          "browser_snapshot_failed",
          error instanceof Error ? error.message : String(error),
          { cause: error }
        )
      }
    }
    const frames = record.page.frames()
    for (let offset = 0; offset < frames.length;) {
      const remaining = MAX_SNAPSHOT_NODES - nodes.length
      if (!remaining) {
        truncated = true
        break
      }
      // Read the main document first. Reduce overlap as its remaining node
      // budget shrinks. Even on failure, drain all overlay writers before
      // releasing the per-page scan lock to the next generation.
      const width =
        offset === 0
          ? 1
          : Math.max(1, Math.floor((MAX_FRAME_SCANS * remaining) / MAX_SNAPSHOT_NODES))
      const batch = frames.slice(offset, offset + width)
      offset += batch.length
      const results = await Promise.allSettled(batch.map(readFrame))
      check()
      for (const [index, result] of results.entries()) {
        if (result.status === "rejected") throw result.reason
        const frame = batch[index]
        const isMain = frame === mainFrame
        const frameSnapshot = result.value
        if (!frameSnapshot || (!isMain && frame.isDetached?.())) continue
        if (frameSnapshot.truncated === true) truncated = true
        const frameIndex = isMain ? 0 : ++childFrameIndex
        let frameSeq = 0
        if (frame === mainFrame) {
          url = frameSnapshot.url || url
          title = frameSnapshot.title
        }
        if (frameSnapshot.clipped && typeof frameSnapshot.clipped === "object") {
          clippedAbove += Number(frameSnapshot.clipped.above) || 0
          clippedBelow += Number(frameSnapshot.clipped.below) || 0
          clippedTotal += Number(frameSnapshot.clipped.total) || 0
        }
        for (const node of frameSnapshot.nodes ?? []) {
          if (node.secret || SECRET_FIELD.test(`${node.name} ${node.tag} ${node.type ?? ""}`))
            continue
          if (nodes.length >= MAX_SNAPSHOT_NODES) {
            truncated = true
            break
          }
          const opaqueRef = isMain
            ? `s${record.refNamespace}g${generation}e${++mainSeq}`
            : `s${record.refNamespace}g${generation}f${frameIndex}e${++frameSeq}`
          references.set(opaqueRef, {
            sessionId,
            pageId,
            generation,
            frame,
            nativeRef: node.ref,
          })
          nodes.push({
            ...node,
            ref: opaqueRef,
            value: node.value,
            ...(frame === mainFrame ? {} : { frame: true }),
          })
        }
      }
    }
    title ??= await record.page.title()
    check()
    // Publish refs only after every frame succeeded: failed snapshots expose no usable refs.
    for (const [reference, target] of references) this.references.set(reference, target)
    return {
      generation,
      url,
      title,
      nodes,
      ...(truncated ? { truncated: true } : {}),
      blockedDomains: [...session.blockedDomains],
      ...(clippedTotal > 0
        ? { clipped: { above: clippedAbove, below: clippedBelow, total: clippedTotal } }
        : {}),
    }
  }

  async act(sessionId, reference, action, args) {
    if (action === "act_at") {
      return this.actAt(sessionId, {
        x: args?.x,
        y: args?.y,
        action: args?.action ?? "click",
        button: args?.button,
        modifiers: args?.modifiers,
      })
    }
    const session = this.requireSession(sessionId)
    const { pageId, record: acting } = this.activeRecord(session)
    return this.inSubmissionWindow(
      session,
      pageId,
      () => this.actInWindow(session, acting.generation, reference, action, args),
      { generation: acting.generation }
    )
  }

  async actInWindow(session, generation, reference, action, args) {
    const modifiers = normalizeModifiers(args?.modifiers)
    return this.runActionWithDialog(session, generation, async (signal) => {
      const clickOptions = modifiers.length ? { modifiers, signal } : { signal }
      const { element, dispose } = await this.resolveTarget(session, reference)
      try {
        if (
          await element.evaluate((node) => {
            const descriptor = [
              node.getAttribute?.("type"),
              node.getAttribute?.("name"),
              node.id,
              node.getAttribute?.("autocomplete"),
              node.getAttribute?.("placeholder"),
              node.getAttribute?.("aria-label"),
            ].join(" ")
            return /password|passcode|one[\s-]?time|otp|token|secret|verification[\s-]?code|密码|口令|验证码/i.test(
              descriptor
            )
          })
        ) {
          throw new RemoteBrowserError(
            "browser_human_input_required",
            "Credential fields require human takeover"
          )
        }
        if ((action === "fill" || action === "type") && (args?.text ?? null) === null)
          throw new RemoteBrowserError(
            "browser_option_invalid",
            "No text was given. An empty text clears the field."
          )
        signal.throwIfAborted()
        if (action === "click") await element.click(clickOptions)
        else if (action === "double_click") await element.dblclick(clickOptions)
        else if (action === "hover") await element.hover({ signal })
        else if (action === "focus") await element.focus()
        else if (action === "fill") await element.fill(String(args.text), { signal })
        else if (action === "type") await element.type(String(args.text), { signal })
        else if (action === "select") {
          // Without a value Playwright clears the control.
          if (args?.value === undefined || args.value === null)
            throw new RemoteBrowserError("browser_option_invalid", "A value to select is required")
          await element.selectOption(args.value, { signal })
        } else if (action === "key") await element.press(keyChord(args?.key), { signal })
        else if (action === "scroll_by") {
          const { direction, amount } = args ?? {}
          if (!["up", "down", "left", "right"].includes(direction) || !Number.isFinite(amount))
            throw new RemoteBrowserError("browser_option_invalid", "Invalid scroll distance")
          await element.evaluate(scrollElementBy, { direction, amount })
        } else if (action === "scroll") await element.scrollIntoViewIfNeeded({ signal })
        else throw new RemoteBrowserError("browser_action_invalid", "Unsupported browser action")
        return { ok: true, error: null, generation }
      } finally {
        await dispose()
      }
    })
  }

  async actAt(sessionId, options = {}) {
    const session = this.requireSession(sessionId)
    const x = Number(options.x)
    const y = Number(options.y)
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new RemoteBrowserError(
        "browser_option_invalid",
        "x and y must be finite viewport coordinates"
      )
    }
    const action = options.action === undefined ? "click" : String(options.action)
    if (!ACT_AT_ACTIONS.has(action)) {
      throw new RemoteBrowserError("browser_action_invalid", "Unsupported coordinate action")
    }
    const button = options.button === undefined ? "left" : String(options.button)
    if (!ACT_AT_BUTTONS.has(button)) {
      throw new RemoteBrowserError("browser_option_invalid", "Unsupported mouse button")
    }
    const modifiers = normalizeModifiers(options.modifiers)
    const { pageId, record: acting } = this.activeRecord(session)
    return this.inSubmissionWindow(
      session,
      pageId,
      () => this.actAtInWindow(session, acting, x, y, action, button, modifiers),
      { generation: acting.generation }
    )
  }

  async actAtInWindow(session, record, x, y, action, button, modifiers) {
    const { page, generation } = record
    return this.runActionWithDialog(session, generation, async (signal) => {
      const isSecret = await page
        .evaluate(
          ({ px, py }) => {
            if (
              typeof document === "undefined" ||
              typeof document.elementFromPoint !== "function"
            ) {
              return false
            }
            const node = document.elementFromPoint(px, py)
            if (!node) return false
            const descriptor = [
              node.getAttribute?.("type"),
              node.getAttribute?.("name"),
              node.id,
              node.getAttribute?.("autocomplete"),
              node.getAttribute?.("placeholder"),
              node.getAttribute?.("aria-label"),
            ].join(" ")
            return /password|passcode|one[\s-]?time|otp|token|secret|verification[\s-]?code|密码|口令|验证码/i.test(
              descriptor
            )
          },
          { px: x, py: y }
        )
        .catch(() => false)
      if (isSecret) {
        throw new RemoteBrowserError(
          "browser_human_input_required",
          "Credential fields require human takeover"
        )
      }
      const pressed = []
      try {
        for (const mod of modifiers) {
          signal.throwIfAborted()
          if (typeof page.keyboard?.down === "function") {
            await page.keyboard.down(mod)
            pressed.push(mod)
          }
        }
        signal.throwIfAborted()
        if (action === "hover") {
          await page.mouse.move(x, y)
        } else if (action === "double_click") {
          await page.mouse.dblclick(x, y, { button })
        } else {
          await page.mouse.click(x, y, { button })
        }
        return { ok: true, error: null, generation }
      } finally {
        for (let i = pressed.length - 1; i >= 0; i -= 1) {
          await page.keyboard?.up?.(pressed[i]).catch(() => undefined)
        }
      }
    })
  }

  async drag(sessionId, sourceRef, targetRef) {
    const session = this.requireSession(sessionId)
    const { pageId, record: acting } = this.activeRecord(session)
    const generation = acting.generation
    return this.inSubmissionWindow(
      session,
      pageId,
      () => this.dragInWindow(session, generation, sourceRef, targetRef),
      { generation }
    )
  }

  async dragInWindow(session, generation, sourceRef, targetRef) {
    const { page } = this.activeRecord(session)
    return this.runActionWithDialog(session, generation, async (signal) => {
      const source = await this.resolveTarget(session, sourceRef)
      let target
      try {
        target = await this.resolveTarget(session, targetRef)
        if (source.generation !== target.generation)
          throw new RemoteBrowserError("browser_stale_ref", "Browser reference is stale")
        // These are ElementHandles. dragTo belongs to Locator.
        await source.element.hover({ signal })
        signal.throwIfAborted()
        await page.mouse.down()
        try {
          await target.element.hover({ signal })
        } finally {
          await page.mouse.up()
        }
        return { ok: true, error: null, generation: source.generation }
      } finally {
        await Promise.allSettled([source.dispose(), target?.dispose()])
      }
    })
  }

  /**
   * Answer a dialog: the addressed page's, else the one in front, else — for a
   * caller that cannot know which tab raised it — whichever tab has one.
   */
  async handleDialog(sessionId, { accept, promptText } = {}) {
    const session = this.requireSession(sessionId)
    const pending = this.pendingDialogFor(session)
    if (!pending) {
      throw new RemoteBrowserError("browser_dialog_not_found", "No browser dialog is pending")
    }
    const holder = session.pages.get(pending.pageId)
    const lane = pending.lane
    const action = lane?.pendingAction ?? null
    // Accepting a "submit this?" confirm lets the action's submission go out.
    const guard = session.submissions
    const endWindow = guard.beginAction(pending.pageId)
    const heldBefore = guard.heldCount(pending.pageId)
    try {
      if (accept) await pending.dialog.accept(promptText)
      else await pending.dialog.dismiss()
      let actionError = null
      if (action) {
        try {
          await action
        } catch (error) {
          // A held submission outlasting Playwright's timeout is not a failure.
          if (error?.name !== "TimeoutError" || guard.heldCount(pending.pageId) === heldBefore) {
            actionError = error instanceof Error ? error.message : String(error)
          }
        }
      }
      if (guard.mode === "hold") await delay(SUBMISSION_SETTLE_MS)
      return {
        ok: actionError === null,
        error: actionError,
        generation: holder?.generation ?? 0,
      }
    } finally {
      endWindow()
      if (holder?.pendingDialog === pending) holder.pendingDialog = null
      this.schedulePagesChanged(session)
      if (lane) {
        lane.pendingAction = null
        lane.actionInFlight = false
      }
    }
  }

  pendingDialogFor(session) {
    const target = pageTarget.getStore()
    if (target && target.sessionId === session.id) {
      return session.pages.get(target.pageId)?.pendingDialog ?? null
    }
    const active = session.activePageId ? session.pages.get(session.activePageId) : null
    if (active?.pendingDialog) return active.pendingDialog
    for (const record of session.pages.values()) {
      if (record.pendingDialog) return record.pendingDialog
    }
    return null
  }

  async pressKey(sessionId, key, reference = "") {
    if (reference) return this.act(sessionId, reference, "key", { key })
    const session = this.requireSession(sessionId)
    const { pageId, page, record } = this.activeRecord(session)
    return this.inSubmissionWindow(
      session,
      pageId,
      () => this.pressKeyInWindow(session, page, record, key),
      { generation: record.generation }
    )
  }

  async pressKeyInWindow(session, page, record, key) {
    return this.runActionWithDialog(session, record.generation, async (signal) => {
      const sensitive = await page.evaluate(() => {
        const element = document.activeElement
        if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
          return false
        }
        const descriptor = [
          element.type,
          element.name,
          element.id,
          element.autocomplete,
          element.placeholder,
          element.getAttribute("aria-label"),
        ].join(" ")
        return /password|passcode|one[\s-]?time|otp|token|secret|verification[\s-]?code|密码|口令|验证码/i.test(
          descriptor
        )
      })
      if (sensitive) {
        throw new RemoteBrowserError(
          "browser_human_input_required",
          "Credential fields require human takeover"
        )
      }
      signal.throwIfAborted()
      await page.keyboard.press(keyChord(key))
      return { ok: true, error: null, generation: record.generation }
    })
  }

  async scroll(sessionId, { reference = "", direction = "down", amount = 600 }) {
    if (reference) return this.act(sessionId, reference, "scroll", { direction, amount })
    const session = this.requireSession(sessionId)
    const { page, record } = this.activeRecord(session)
    const edgeDelta = 10_000_000
    const x = direction === "left" ? -amount : direction === "right" ? amount : 0
    const y =
      direction === "top"
        ? -edgeDelta
        : direction === "bottom"
          ? edgeDelta
          : direction === "up"
            ? -amount
            : direction === "down"
              ? amount
              : 0
    return this.runActionWithDialog(session, record.generation, async () => {
      await page.mouse.wheel(x, y)
      return { ok: true, error: null, generation: record.generation }
    })
  }

  isPageRedacted(session, pageId) {
    return Boolean(
      session._humanKeyboardInputAll ||
      (pageId != null && session.humanKeyboardInputPages.has(pageId))
    )
  }

  async evaluate(sessionId, expression, options = {}) {
    const session = this.requireSession(sessionId)
    // After a human typed into the page (or a vault credential was filled),
    // arbitrary script could read the entered secrets back out of the DOM.
    if (session._humanKeyboardInputAll) {
      throw new RemoteBrowserError(
        "browser_human_input_required",
        "browser_evaluate is disabled after human input or a credential fill in this session"
      )
    }
    const { pageId, page, record } = this.activeRecord(session)
    const approvedCredentialFill =
      options?.credentialFillApproved === true &&
      !record.humanTyped &&
      record.credentialFilled === true
    if (this.isPageRedacted(session, pageId) && !approvedCredentialFill) {
      throw new RemoteBrowserError(
        "browser_human_input_required",
        "browser_evaluate is disabled after human input or a credential fill in this session"
      )
    }
    const hostname = new URL(page.url()).hostname
    if (!["localhost", "127.0.0.1", "[::1]"].includes(hostname)) {
      return { ok: false, error: "browser_evaluate is disabled on public origins" }
    }
    return this.inSubmissionWindow(session, pageId, () =>
      this.evaluateInWindow(session, page, record, expression)
    )
  }

  async evaluateInWindow(session, page, record, expression) {
    return this.runActionWithDialog(session, record.generation, async () => {
      try {
        return {
          ok: true,
          value: await page.evaluate((source) => globalThis.eval(source), expression),
        }
      } catch (error) {
        return { ok: false, error: String(error) }
      }
    })
  }

  /** Dedicated isolated world: site scripts and shared storage are untrusted. */
  recordingWorld(session, record) {
    record.recordingWorld ??= (async () => {
      const cdp = await session.context.newCDPSession(record.page)
      const worldName = "cognia-recording"
      // Execution context → frame. Only the main frame of the moment records.
      const contexts = new Map()
      const world = { cdp, worldName, contexts, mainFrameId: null, script: null }
      cdp.on("Runtime.executionContextCreated", ({ context }) => {
        if (context.name === worldName) contexts.set(context.id, context.auxData?.frameId)
      })
      cdp.on("Runtime.executionContextDestroyed", ({ executionContextId }) => {
        contexts.delete(executionContextId)
      })
      cdp.on("Runtime.executionContextsCleared", () => contexts.clear())
      cdp.on("Runtime.bindingCalled", ({ name, payload, executionContextId }) => {
        if (
          name !== "__cogniaRecordStep" ||
          !record.recordingActive ||
          world.mainFrameId === null ||
          contexts.get(executionContextId) !== world.mainFrameId
        )
          return
        try {
          const steps = normalizeRecordingSteps(`[${payload}]`)
          if (record.recordingSteps.length >= 500) throw new Error("Recording step limit reached")
          record.recordingSteps.push(...steps)
        } catch {
          record.recordingError = new RemoteBrowserError(
            "browser_recording_invalid",
            "Recording event was invalid or exceeded its limit"
          )
        }
      })
      await cdp.send("Runtime.enable")
      await cdp.send("Page.enable")
      await cdp.send("Runtime.addBinding", {
        name: "__cogniaRecordStep",
        executionContextName: worldName,
      })
      return world
    })()
    return record.recordingWorld
  }

  /** The page's own helpers, installed in the isolated world. */
  recordingSource() {
    return `window.__cogniaIsolatedRecording = true;\n${this.automationCoreScript}\n${this.overlayScript}\n`
  }

  /**
   * Arm documents that are still to come, or no longer do. Steps travel to a
   * host-owned queue, so navigation cannot restore site-authored sessionStorage
   * or discard the last click before leaving a page.
   */
  async armRecordingDocuments(world, armed) {
    if (armed && !world.script) {
      world.script = world.cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        worldName: world.worldName,
        source: `${this.recordingSource()}${recordingCall("resume")}`,
      })
      await world.script
    } else if (!armed && world.script) {
      const { identifier } = await world.script
      world.script = null
      await world.cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier })
    }
  }

  async recordingEvaluate(session, record, action) {
    try {
      const world = await this.recordingWorld(session, record)
      const { cdp, worldName, contexts } = world
      if (action === "stop") await this.armRecordingDocuments(world, false)
      else if (action !== "drain") await this.armRecordingDocuments(world, true)
      const { frameTree } = await cdp.send("Page.getFrameTree")
      const frameId = frameTree.frame.id
      world.mainFrameId = frameId
      const evaluate = async (contextId, expression) => {
        const answer = await cdp.send("Runtime.evaluate", {
          contextId,
          expression,
          returnByValue: true,
        })
        if (answer.exceptionDetails) throw new Error("Recording helper unavailable")
        return answer.result?.value
      }
      // The helpers are large and a drain runs several times a second: send them
      // only to a document that does not have them yet.
      const installed = [...contexts].findLast(([, frame]) => frame === frameId)?.[0]
      const known =
        installed === undefined ? null : await evaluate(installed, recordingCall(action))
      if (known !== null && known !== undefined) return known
      const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
        frameId,
        worldName,
        grantUniveralAccess: false,
      })
      contexts.set(executionContextId, frameId)
      return await evaluate(executionContextId, `${this.recordingSource()}${recordingCall(action)}`)
    } catch (error) {
      // Losing a document during navigation is retriable. All other helper
      // failures invalidate the take instead of saving a partial recording.
      if (
        /Execution context was destroyed|Cannot find context|Cannot find frame/i.test(String(error))
      )
        throw error
      throw new RemoteBrowserError(
        "browser_recording_unavailable",
        "Recording helper unavailable",
        {
          cause: error,
        }
      )
    }
  }

  /** Human recording observation; never accepts page-authored JavaScript. */
  async recordingControl(sessionId, action) {
    const session = this.requireSession(sessionId)
    if (!["start", "resume", "stop", "drain"].includes(action)) {
      throw new RemoteBrowserError("browser_recording_invalid", "Unsupported recording action")
    }
    const { pageId, record } = this.activeRecord(session)
    // An open dialog stops the page's scripts, not what they already reported:
    // the click that opened it is in the queue.
    const held = record.pendingDialog && (action === "drain" || action === "stop")
    if (!held) this.assertNoPendingDialog(session, pageId)
    if (action === "start") {
      record.recordingSteps = []
      record.recordingError = null
    }
    if (action === "start" || action === "resume") record.recordingActive = true
    let raw = "1"
    try {
      if (!held) raw = await this.recordingEvaluate(session, record, action)
      else if (action === "stop")
        // The renderer answers once the dialog is gone.
        void record.recordingWorld
          ?.then((world) => this.armRecordingDocuments(world, false))
          .catch(() => undefined)
    } catch (error) {
      if (action === "start") record.recordingActive = false
      throw error
    }
    if (action === "stop") record.recordingActive = false
    if (record.recordingError) throw record.recordingError
    if (action === "drain") {
      // Evaluation flushes earlier binding events before this response.
      if (record.recordingWorld || held)
        return normalizeRecordingSteps((record.recordingSteps ?? []).splice(0))
      return normalizeRecordingSteps(raw)
    }
    if (raw !== "1")
      throw new RemoteBrowserError("browser_recording_unavailable", "Recording helper failed")
    return null
  }

  /**
   * A recorded element's ref: the one at `selector` if its name and row are
   * still what `recorded` says, else the only one of which that is true.
   * Recorded selectors address the main document; refs keep page/generation
   * affinity.
   */
  async resolveRecordedTarget(sessionId, selector, recorded) {
    const session = this.requireSession(sessionId)
    if (typeof selector !== "string" || !selector || selector.length > 4096) {
      throw new RemoteBrowserError("browser_recording_invalid", "Invalid recorded selector")
    }
    const target = { selector }
    for (const key of ["role", "name", "row"]) {
      const value = recorded?.[key]
      if (value === undefined) continue
      if (value !== null && (typeof value !== "string" || value.length > 4096))
        throw new RemoteBrowserError("browser_recording_invalid", "Invalid recorded target")
      target[key] = value
    }
    this.assertNoPendingDialog(session)
    return this.scanReferences(session, async (pageId, record, generation, check) => {
      const frame = pageMainFrame(record.page)
      const nativeRef = await frame.evaluate((value) => {
        const descriptor = Object.getOwnPropertyDescriptor(window, "__cogniaRecordedRefFor")
        if (
          !descriptor ||
          descriptor.writable ||
          descriptor.configurable ||
          typeof descriptor.value !== "function"
        ) {
          throw new Error("Recorded-target helper unavailable")
        }
        return descriptor.value(value)
      }, JSON.stringify(target))
      if (nativeRef === "") return ""
      if (typeof nativeRef !== "string" || !/^e\d+$/.test(nativeRef)) {
        throw new RemoteBrowserError("browser_recording_invalid", "Invalid recorded target ref")
      }
      check()
      const ref = `s${record.refNamespace}g${generation}r1`
      this.references.set(ref, { sessionId, pageId, generation, frame, nativeRef })
      return ref
    })
  }

  async getPage(sessionId) {
    const session = this.requireSession(sessionId)
    const { page } = this.activeRecord(session)
    return { url: page.url(), title: await page.title() }
  }

  // CSS `zoom` reflows into the JPEG screencast (unlike CDP setPageScaleFactor,
  // which is pinch-only). It resets on navigation, so `applyZoom` re-applies the
  // session's factor after every navigate/history.
  async setZoom(sessionId, zoom) {
    const session = this.requireSession(sessionId)
    const { page, record } = this.activeRecord(session)
    const numeric = Number(zoom)
    const factor = Number.isFinite(numeric) ? Math.min(5, Math.max(0.25, numeric)) : 1
    return this.runActionWithDialog(session, record.generation, async () => {
      session.zoom = factor
      record.zoom = factor
      record.fitToWidth = false
      record.viewportRevision = (record.viewportRevision ?? 0) + 1
      await page.evaluate((value) => {
        document.documentElement.style.zoom = String(value)
      }, factor)
      this.schedulePagesChanged(session)
      return { ok: true, zoom: factor }
    })
  }

  async applyZoom(session) {
    const { record } = this.activeRecord(session)
    if (record.fitToWidth) {
      record.fitReset = true
      await this.applyFitToWidth(session, record)
      return
    }
    const factor = session.zoom
    if (!factor || factor === 1) return
    try {
      const { page } = this.activeRecord(session)
      await page.evaluate((value) => {
        document.documentElement.style.zoom = String(value)
      }, factor)
    } catch {
      // Page may be mid-navigation; the next navigate re-applies.
    }
  }

  async applyFitToWidth(session, record) {
    if (!record.fitToWidth || record.pendingDialog) return null
    const viewport = record.page.viewportSize() ?? this.viewport
    const revision = record.viewportRevision
    const result = await record.page.evaluate(fitPageToWidth, {
      width: viewport.width,
      reset: record.fitReset === true,
    })
    if (!record.fitToWidth || record.viewportRevision !== revision) return null
    if (!Number.isFinite(result?.zoom) || result.zoom <= 0 || result.zoom > 1) return null
    record.fitReset = false
    if (record.zoom !== result.zoom) {
      record.zoom = result.zoom
      this.schedulePagesChanged(session)
    }
    return result
  }

  /**
   * Re-check fit-to-width after the page painted, without holding the frame:
   * one layout read per `FIT_CHECK_INTERVAL_MS`, plus one trailing check when
   * damage arrived while a check was running.
   */
  scheduleFitCheck(session, record) {
    if (!record.fitToWidth) return
    if (record.fitCheck) {
      record.fitCheck.again = true
      return
    }
    const check = { again: false }
    record.fitCheck = check
    const timer = setTimeout(async () => {
      try {
        if (!session.closing && session.pages.get(session.activePageId) === record) {
          // The page changed but its full re-measure is rate-limited: check
          // again even if nothing else paints in the meantime.
          if ((await this.applyFitToWidth(session, record))?.pending) check.again = true
        }
      } catch {
        // Mid-navigation or a closed page: the next painted frame retries.
      } finally {
        record.fitCheck = null
        if (check.again) this.scheduleFitCheck(session, record)
      }
    }, FIT_CHECK_INTERVAL_MS)
    timer.unref?.()
  }

  // Find-in-page runs the injected `__cogniaFind` helper directly (NOT the
  // localhost-gated `evaluate`), so it works on any origin the session allows.
  async find(sessionId, query, options = {}) {
    const session = this.requireSession(sessionId)
    this.assertNoPendingDialog(session)
    const { page, record } = this.activeRecord(session)
    if (session.injectOverlay === false) {
      const text = String(query ?? "")
      const matchCase = options?.matchCase === true
      const previous = record.viewerFind
      const index =
        previous?.query === text && previous.matchCase === matchCase
          ? previous.index + (options?.forward === false ? -1 : 1)
          : 0
      const result = await page.evaluate(findWithoutOverlay, { query: text, matchCase, index })
      record.viewerFind = { query: text, matchCase, index: result.index }
      return result
    }
    return page.evaluate((args) => window.__cogniaFind(args.query, args.options || {}), {
      query: String(query ?? ""),
      options: options ?? {},
    })
  }

  async findClear(sessionId) {
    const session = this.requireSession(sessionId)
    this.assertNoPendingDialog(session)
    const { page, record } = this.activeRecord(session)
    if (session.injectOverlay === false) {
      await page.evaluate(findWithoutOverlay, { query: "" })
      record.viewerFind = null
    } else {
      await page.evaluate(() => window.__cogniaFindClear())
    }
    return { ok: true }
  }

  // ---- Element pick and Browser Adjust (ADR-0214) ---------------------------
  // Each op calls one fixed overlay function with JSON arguments, never caller
  // JS, so like `find` it skips the loopback- and keyboard-gated `evaluate`.
  // What the page answers is untrusted and checked in element-selection.mjs.

  /** Arm or disarm the in-page picker on the addressed (else the front) page. */
  async setSelectMode(sessionId, on, labels) {
    const session = this.requireSession(sessionId)
    this.assertNoPendingDialog(session)
    const { page } = this.activeRecord(session)
    const panelLabels = normalizePanelLabels(labels)
    const armed = await page.evaluate(
      (args) => {
        if (typeof window.__cogniaSetSelectMode !== "function") return false
        if (args.labels && typeof window.__cogniaSetPanelLabels === "function") {
          window.__cogniaSetPanelLabels(args.labels)
        }
        window.__cogniaSetSelectMode(args.on)
        return true
      },
      { on: Boolean(on), labels: panelLabels ? JSON.stringify(panelLabels) : null }
    )
    if (!armed) throw overlayUnavailable()
    return { ok: true, on: Boolean(on) }
  }

  /** Take the picks the overlay buffered since the last drain. */
  async drainSelection(sessionId) {
    const session = this.requireSession(sessionId)
    this.assertNoPendingDialog(session)
    const { page, pageId } = this.activeRecord(session)
    const raw = await page.evaluate(() =>
      typeof window.__cogniaGetSelection === "function" ? window.__cogniaGetSelection() : null
    )
    if (raw === null) throw overlayUnavailable()
    return selectionResult(() => normalizeSelectionDrain(raw, selectionPaneId(pageId)))
  }

  /** Drop the picks and the in-page info panel (the comment was sent or cancelled). */
  async clearSelection(sessionId) {
    const session = this.requireSession(sessionId)
    this.assertNoPendingDialog(session)
    const { page } = this.activeRecord(session)
    await page.evaluate(() => {
      if (typeof window.__cogniaClearSelection === "function") window.__cogniaClearSelection()
    })
    return { ok: true }
  }

  /** The selection payload for a snapshot ref (`browser_annotate`). */
  async selectionForRef(sessionId, reference) {
    const session = this.requireSession(sessionId)
    this.assertNoPendingDialog(session)
    const { pageId, record } = this.activeRecord(session)
    const target = this.references.get(String(reference ?? ""))
    if (
      !target ||
      target.sessionId !== session.id ||
      target.pageId !== pageId ||
      target.generation !== record.generation
    ) {
      return { ok: false, error: `Unknown or stale ref: ${String(reference)}`, selection: null }
    }
    const raw = await target.frame.evaluate(
      (ref) =>
        typeof window.__cogniaSelectionForRef === "function"
          ? window.__cogniaSelectionForRef(ref)
          : null,
      target.nativeRef
    )
    if (raw === null) throw overlayUnavailable()
    return selectionResult(() => normalizeSelectionForRef(raw, selectionPaneId(pageId)))
  }

  /** Browser Adjust: preview or revert a draft; resolves the overlay's JSON answer. */
  async adjust(sessionId, action, input) {
    const session = this.requireSession(sessionId)
    this.assertNoPendingDialog(session)
    const { page } = this.activeRecord(session)
    let request
    try {
      request = normalizeAdjustRequest(action, input)
    } catch (error) {
      throw new RemoteBrowserError("browser_option_invalid", error.message, { cause: error })
    }
    const raw = await page.evaluate(
      (args) =>
        typeof window.__cogniaAdjust === "function"
          ? window.__cogniaAdjust(args.action, args.json)
          : null,
      { action: request.action, json: JSON.stringify(request.input) }
    )
    if (raw === null) throw overlayUnavailable()
    return selectionResult(() => ({ ok: true, result: normalizeAdjustResult(raw) }))
  }

  /**
   * A user-chrome tab lives in the user's own browser context, so the pick
   * signal is bound per tab Cognia drives rather than on the whole context.
   */
  async exposeSelectionSignal(session, page) {
    if (typeof page.exposeBinding !== "function") return
    await page.exposeBinding(SELECTION_SIGNAL_BINDING, (source, payload) =>
      this.onSelectionSignal(session, source, payload)
    )
  }

  /**
   * The overlay's page→runtime pick signal. The embedded webview gets the same
   * `{count, generation}` from a sentinel navigation it intercepts; here it is a
   * Playwright binding, forwarded as an `element.selected` event so the pane
   * showing that page drains it. Only a page's main frame picks. The page's
   * `generation` is checked but not forwarded (see below).
   */
  onSelectionSignal(session, source, payload) {
    if (session.closing) return
    const page = source?.page
    const pageId = page ? session.pageIds.get(page) : undefined
    if (!pageId) return
    if (source.frame && source.frame !== pageMainFrame(page)) return
    const count = Number(payload?.count)
    const generation = Number(payload?.generation)
    if (!Number.isSafeInteger(count) || count < 0 || count > MAX_SELECTIONS) return
    if (!Number.isSafeInteger(generation) || generation < 1) return
    const record = session.pages.get(pageId)
    if (!record) return
    // The page's own generation restarts with every document; the pane
    // dedupes on this one, which only grows for the page's lifetime.
    record.selectionSignals = (record.selectionSignals ?? 0) + 1
    this.emit({
      type: "element.selected",
      sessionId: session.id,
      pageId,
      count,
      generation: record.selectionSignals,
    })
  }

  /** The addressed (else the front) page's console since the last read. */
  async readConsole(sessionId, readerId) {
    const record = this.addressedRecordOrNull(this.requireSession(sessionId, { touch: false }))
    return record ? readDiagnostics(record, "console", readerId) : []
  }

  /** The addressed (else the front) page's requests since the last read. */
  async readNetwork(sessionId, readerId) {
    const record = this.addressedRecordOrNull(this.requireSession(sessionId, { touch: false }))
    return record ? readDiagnostics(record, "network", readerId) : []
  }

  async history(sessionId, operation) {
    const session = this.requireSession(sessionId)
    const { pageId, page, record } = this.activeRecord(session)
    // A reload or a step back may send a form again.
    return this.inSubmissionWindow(
      session,
      pageId,
      () => this.historyInWindow(session, sessionId, pageId, page, record, operation),
      { generation: record.generation }
    )
  }

  async historyInWindow(session, sessionId, pageId, page, record, operation) {
    return this.runActionWithDialog(session, record.generation, async (signal) => {
      await page[operation]({ waitUntil: "domcontentloaded", signal })
      this.invalidatePage(sessionId, pageId)
      await this.applyZoom(session)
      return { ok: true, error: null, generation: record.generation }
    })
  }

  back(sessionId) {
    return this.history(sessionId, "goBack")
  }

  forward(sessionId) {
    return this.history(sessionId, "goForward")
  }

  reload(sessionId) {
    return this.history(sessionId, "reload")
  }

  async stop(sessionId) {
    const session = this.requireSession(sessionId)
    const { page, record } = this.activeRecord(session)
    return this.runActionWithDialog(session, record.generation, async () => {
      await page.evaluate(() => window.stop())
      return { ok: true, error: null, generation: record.generation }
    })
  }

  async waitForText(sessionId, text, options = {}) {
    const page = this.activeRecord(this.requireSession(sessionId)).page
    return this.waitFor(() =>
      page
        .getByText(text, { exact: false })
        .filter({ visible: true })
        .first()
        .waitFor({
          state: options.mode === "disappear" ? "hidden" : "visible",
          timeout: options.timeoutMs ?? 5000,
        })
    )
  }

  async waitForSelector(sessionId, selector, options = {}) {
    const page = this.activeRecord(this.requireSession(sessionId)).page
    return this.waitFor(() =>
      page
        .locator(selector)
        .filter({ visible: true })
        .first()
        .waitFor({
          state: options.mode === "disappear" ? "hidden" : "visible",
          timeout: options.timeoutMs ?? 5000,
        })
    )
  }

  async waitForNetworkIdle(sessionId, options = {}) {
    const page = this.activeRecord(this.requireSession(sessionId)).page
    return this.waitFor(() =>
      page.waitForLoadState("networkidle", { timeout: options.timeoutMs ?? 10000 })
    )
  }

  async waitForLoad(sessionId, options = {}) {
    const page = this.activeRecord(this.requireSession(sessionId)).page
    const timeout = options.timeoutMs ?? 8000
    const delayMs = Math.max(0, options.initialDelayMs ?? 0)
    const start = performance.now()
    if (delayMs) await delay(timeout > 0 ? Math.min(delayMs, timeout) : delayMs)
    const remaining = timeout - (performance.now() - start)
    if (timeout > 0 && remaining <= 0) return { ok: false, timedOut: true }
    const budget = timeout ? Math.max(1, Math.ceil(remaining)) : 0
    if (!options.targetUrl && !options.fromUrl)
      return this.waitFor(() => page.waitForLoadState("load", { timeout: budget }))
    const canonical = (value) => (URL.canParse(value) ? new URL(value).href : value)
    const target = canonical(options.targetUrl)
    const from = canonical(options.fromUrl)
    return this.waitFor(() =>
      page.waitForURL((url) => url.href === target || (from !== undefined && url.href !== from), {
        waitUntil: "load",
        timeout: budget,
      })
    )
  }

  async waitFor(callback) {
    try {
      await callback()
      return { ok: true, timedOut: false }
    } catch (error) {
      if (
        (error instanceof Error && error.name === "TimeoutError") ||
        String(error).toLowerCase().includes("timeout")
      ) {
        return { ok: false, timedOut: true }
      }
      throw error
    }
  }

  collectMainFrameLabelMap(sessionId, pageId, record) {
    const mainFrame = pageMainFrame(record.page)
    const labels = {}
    for (const [opaqueRef, target] of this.references) {
      if (
        target.sessionId === sessionId &&
        target.pageId === pageId &&
        target.generation === record.generation &&
        target.frame === mainFrame
      ) {
        labels[target.nativeRef] = opaqueRef
      }
    }
    return labels
  }

  async screenshot(sessionId, options = {}) {
    const session = this.requireSession(sessionId)
    const { pageId, page, record } = this.activeRecord(session)
    const scope = options.scope ?? (options.ref ? "element" : "viewport")
    if (scope === "element") {
      if (!options.ref) {
        throw new RemoteBrowserError(
          "browser_screenshot_ref_required",
          "Element screenshot requires a ref"
        )
      }
      const target = await this.resolveTarget(session, options.ref)
      try {
        const [bytes, box] = await Promise.all([
          target.element.screenshot({ type: "png" }),
          target.element.boundingBox(),
        ])
        if (!box)
          throw new RemoteBrowserError("browser_element_not_visible", "Element is not visible")
        return {
          bytes: bytes.toString("base64"),
          width: Math.round(box.width),
          height: Math.round(box.height),
          capturedAt: Date.now(),
          format: "png",
        }
      } finally {
        await target.dispose()
      }
    }
    const annotate = options.annotate === true
    let markCount = 0
    let annotatedGeneration = record.generation
    if (annotate) {
      let labelMap = this.collectMainFrameLabelMap(sessionId, pageId, record)
      if (Object.keys(labelMap).length === 0) {
        await this.snapshot(sessionId, { viewportOnly: scope !== "fullPage" })
        labelMap = this.collectMainFrameLabelMap(sessionId, pageId, record)
      }
      annotatedGeneration = record.generation
      const placed = await page
        .evaluate(
          (labels) =>
            typeof window.__cogniaSetOfMark === "function"
              ? window.__cogniaSetOfMark(true, labels)
              : { count: 0 },
          labelMap
        )
        .catch(() => ({ count: 0 }))
      markCount = Number(placed?.count) || 0
    }
    let bytes
    try {
      bytes = await page.screenshot({
        type: "png",
        ...(scope === "fullPage" ? { fullPage: true } : {}),
      })
    } finally {
      if (annotate) {
        await page
          .evaluate(() => {
            if (typeof window.__cogniaSetOfMark === "function") window.__cogniaSetOfMark(false)
          })
          .catch(() => undefined)
      }
    }
    const viewport =
      scope === "fullPage"
        ? await page.evaluate(() => ({
            width: Math.max(
              document.documentElement.scrollWidth,
              document.body?.scrollWidth ?? 0,
              window.innerWidth
            ),
            height: Math.max(
              document.documentElement.scrollHeight,
              document.body?.scrollHeight ?? 0,
              window.innerHeight
            ),
          }))
        : (page.viewportSize() ?? this.viewport)
    return {
      bytes: bytes.toString("base64"),
      width: viewport.width,
      height: viewport.height,
      capturedAt: Date.now(),
      format: "png",
      ...(annotate ? { annotated: markCount > 0, markCount, generation: annotatedGeneration } : {}),
    }
  }

  async setFiles(sessionId, reference, relativePaths) {
    const session = this.requireSession(sessionId)
    const { pageId, record } = this.activeRecord(session)
    // A file input's change handler may post the file at once: what it sends
    // is this action's submission (ADR-0239 phase 2b).
    return this.inSubmissionWindow(
      session,
      pageId,
      async () => {
        const paths =
          session.uploadRoots === null
            ? await this.fileBridge.resolveUploads(relativePaths)
            : await resolveLocalUploads(relativePaths, session.uploadRoots)
        return this.setFilesInWindow(session, record, sessionId, pageId, reference, paths)
      },
      { generation: record.generation }
    )
  }

  async setFilesInWindow(session, record, sessionId, pageId, reference, paths) {
    return this.runActionWithDialog(session, record.generation, async (signal) => {
      const target = this.references.get(reference)
      if (
        !target ||
        target.sessionId !== sessionId ||
        target.pageId !== pageId ||
        target.generation !== record.generation
      ) {
        throw new RemoteBrowserError("browser_stale_ref", "Browser reference is stale")
      }
      const handle = await target.frame.evaluateHandle(
        (ref) => window.__cogniaOverlay.resolveRef(ref),
        target.nativeRef
      )
      const element = handle.asElement()
      if (!element) {
        await handle.dispose()
        throw new RemoteBrowserError("browser_invalid_file_target", "Ref is not an element")
      }
      try {
        await element.setInputFiles(paths, { signal })
        return { ok: true, error: null, generation: record.generation }
      } finally {
        await handle.dispose()
      }
    })
  }

  /**
   * Answer the pending file chooser `chooserId` (local mode). An empty `paths`
   * cancels it (the input keeps its files); otherwise every path must resolve
   * under the session's upload roots, exactly as `browser.files.set`. One
   * answer per chooser, whether it succeeded or not.
   */
  async setFileChooserFiles(sessionId, chooserId, paths) {
    const session = this.requireSession(sessionId)
    const pending = session.pendingFileChooser
    if (!session.uploadRoots?.length || !pending || pending.id !== chooserId) {
      throw new RemoteBrowserError(
        "browser_file_chooser_not_found",
        "No matching file chooser is pending"
      )
    }
    session.pendingFileChooser = null
    if (!Array.isArray(paths) || paths.length === 0) return { ok: true, cancelled: true }
    if (!pending.multiple && paths.length > 1) {
      throw new RemoteBrowserError(
        "browser_upload_invalid",
        "This file input accepts a single file"
      )
    }
    const resolved = await resolveLocalUploads(paths, session.uploadRoots)
    await pending.chooser.setFiles(resolved)
    return { ok: true, cancelled: false }
  }

  listDownloads(sessionId) {
    const session = this.requireSession(sessionId)
    if (session.downloads) return session.downloads.list()
    return this.fileBridge
      .listDownloads(sessionId)
      .map((download) => ({ ...download, backend: "remote" }))
  }

  /** Stream the page in front; `setActivePage` moves the stream with it. */
  startScreencast(sessionId, onFrame, { quality = 70, streamId } = {}) {
    const session = this.requireSession(sessionId)
    if (
      streamId !== undefined &&
      (typeof streamId !== "string" || !streamId || streamId.length > 128)
    )
      throw invalidOption("streamId must be a nonempty string of at most 128 characters")
    if (this.isScreencastConsumerRetired(sessionId, streamId)) return Promise.resolve()
    const generation = (session.screencastGeneration ?? 0) + 1
    session.screencastGeneration = generation
    session.screencastRequest = {
      onFrame,
      quality,
      streamId: streamId ?? session.screencastRequest?.streamId,
    }
    const run = async () => {
      await this.releaseScreencast(this.retireScreencast(session)).catch(() => undefined)
      if (session.screencastGeneration !== generation || session.closing || session.restarting)
        return
      await this.attachScreencast(session, generation, onFrame, quality)
    }
    session.screencastTask = (session.screencastTask ?? Promise.resolve())
      .catch(() => undefined)
      .then(run)
    return session.screencastTask
  }

  screencastOptions(session, record, quality, { adaptiveFloor = false } = {}) {
    const viewport = record.page.viewportSize() ?? session.viewport ?? this.viewport
    const local = this.mode === "local"
    const scale = record.presentationScale ?? session.renderScale ?? 1
    const minQuality = local ? 80 : adaptiveFloor ? 45 : 60
    const maxQuality = local ? 100 : 80
    return {
      format: "jpeg",
      quality: Math.max(minQuality, Math.min(maxQuality, quality)),
      maxWidth: local ? Math.ceil(viewport.width * scale) : 1600,
      maxHeight: local ? Math.ceil(viewport.height * scale) : 1200,
      everyNthFrame: 1,
    }
  }

  cancelScreencastResizeTimer(session) {
    if (session.screencastResizeTimer) {
      clearTimeout(session.screencastResizeTimer)
      session.screencastResizeTimer = null
    }
  }

  scheduleScreencastViewportUpdate(session, record) {
    if (this.mode !== "local" || !session.screencast) return
    if (this.screencastResizeDebounceMs <= 0) {
      return this.updateScreencastViewport(session, record)
    }
    this.cancelScreencastResizeTimer(session)
    session.screencastResizeTimer = setTimeout(() => {
      session.screencastResizeTimer = null
      if (session.closing || session.restarting || this.sessions.get(session.id) !== session) return
      void this.updateScreencastViewport(session, record).catch(() => undefined)
    }, this.screencastResizeDebounceMs)
    session.screencastResizeTimer.unref?.()
  }

  async updateScreencastViewport(session, record) {
    if (this.mode !== "local" || !session.screencast) return
    const run = async () => {
      const state = session.screencast
      if (
        !state ||
        session.pages.get(state.pageId) !== record ||
        session.activePageId !== state.pageId
      )
        return
      const options = this.screencastOptions(session, record, session.screencastRequest.quality)
      if (
        state.options.maxWidth === options.maxWidth &&
        state.options.maxHeight === options.maxHeight
      )
        return
      const generation = session.screencastGeneration
      // CDP refuses start while a capture is active. Keep the connection and
      // consumer, but retire old pending ACKs before restarting with new bounds.
      state.paused = true
      state.pending.length = 0
      state.queuedEvent = null
      try {
        await this.screencastTeardown(() => state.cdp.send("Page.stopScreencast"))
        if (
          session.screencast !== state ||
          session.screencastGeneration !== generation ||
          session.activePageId !== state.pageId
        )
          return
        state.paused = false
        await state.cdp.send("Page.startScreencast", options)
        if (session.screencast === state) state.options = options
      } catch (error) {
        if (session.screencast === state) {
          this.retireScreencast(session)
          await this.screencastTeardown(() => state.cdp.detach()).catch(() => undefined)
        }
        throw error
      } finally {
        if (session.screencast === state) state.paused = false
      }
    }
    session.screencastTask = (session.screencastTask ?? Promise.resolve())
      .catch(() => undefined)
      .then(run)
    await session.screencastTask
  }

  async attachScreencast(session, generation, onFrame, quality) {
    const sessionId = session.id
    const pageId = session.activePageId
    const record = pageId ? session.pages.get(pageId) : null
    if (!record) throw new RemoteBrowserError("browser_page_not_found", "No active page")
    const { page } = record
    const cdp = await session.context.newCDPSession(page)
    if (
      this.sessions.get(sessionId) !== session ||
      session.closing ||
      session.restarting ||
      session.screencastGeneration !== generation ||
      session.activePageId !== pageId
    ) {
      await this.screencastTeardown(() => cdp.detach()).catch(() => undefined)
      return
    }
    const baseOptions = this.screencastOptions(session, record, quality)
    const state = {
      cdp,
      pageId,
      sequence: session.screencastSequence ?? 0,
      pending: [],
      queuedEvent: null,
      receive: null,
      options: baseOptions,
      baseQuality: baseOptions.quality,
      burstCount: 0,
      lastFrameAt: 0,
      settleTimer: null,
      qualityUpdateInFlight: false,
    }
    session.screencast = state
    const local = this.mode === "local"
    const receive = async (event, acknowledged = false) => {
      if (
        session.screencast !== state ||
        session.screencastGeneration !== generation ||
        state.paused
      )
        return
      if (local) this.scheduleFitCheck(session, record)
      // Keep the local paint handshake at one frame. The cloud media store
      // replaces older frames, so it can overlap one delivery with its ACK.
      const full = state.pending.length >= (local ? 1 : 2)
      if (!acknowledged && (!local || full)) {
        void cdp
          .send("Page.screencastFrameAck", { sessionId: event.sessionId })
          .catch(() => undefined)
      }
      if (full) {
        state.queuedEvent = event
        return
      }
      session.screencastSequence = ++this.frameSequence
      state.sequence = session.screencastSequence
      const spans = (session.framePages ??= [])
      if (spans.at(-1)?.pageId !== pageId) {
        spans.push({ pageId, from: state.sequence })
        if (spans.length > 32) spans.shift()
      }
      const pending = {
        sequence: state.sequence,
        cdpSessionId: local && !acknowledged ? event.sessionId : null,
      }
      state.pending.push(pending)
      let published = false
      try {
        // The frame is the compositor surface at the density Chromium was
        // launched with (`renderScale`): Retina pixels with no extra capture.
        // The header carries the CSS viewport the input coordinates map to —
        // locally the frame's own metadata, so a resize can never pair a frame
        // with the next frame's dimensions.
        const viewport =
          (local && cssViewportOf(event.metadata)) || page.viewportSize() || this.viewport
        const jpeg = Buffer.from(event.data, "base64")
        if (this.screencastAdaptiveQuality) {
          this.observeScreencastBandwidth(session, record, state, generation, jpeg.length)
        }
        await onFrame(
          encodeMediaFrame({
            sequence: state.sequence,
            width: viewport.width,
            height: viewport.height,
            timestamp: Date.now(),
            jpeg,
          })
        )
        published = true
      } catch {
        // The sink failed (the consumer went away mid-publish). Release this
        // damage signal so the next frame can recover without hanging.
      } finally {
        if (!published && state.pending.includes(pending)) {
          if (pending.cdpSessionId !== null) {
            await cdp
              .send("Page.screencastFrameAck", { sessionId: pending.cdpSessionId })
              .catch(() => undefined)
          }
          this.releaseFrame(state, pending, false)
        }
      }
    }
    state.receive = receive
    cdp.on("Page.screencastFrame", receive)
    try {
      await cdp.send("Page.startScreencast", state.options)
    } catch (error) {
      if (session.screencast === state) {
        await this.releaseScreencast(this.retireScreencast(session)).catch(() => undefined)
      }
      throw error
    }
  }

  async ackScreencastFrame(sessionId, sequence) {
    const state = this.requireSession(sessionId, { touch: false }).screencast
    const pending = state?.pending.find((frame) => frame.sequence === sequence)
    if (!pending) return false
    if (pending.cdpSessionId !== null) {
      await state.cdp.send("Page.screencastFrameAck", { sessionId: pending.cdpSessionId })
    }
    return this.releaseFrame(state, pending, true)
  }

  releaseFrame(state, pending, delivered) {
    const index = state.pending.indexOf(pending)
    if (index < 0) return false
    // A consumer may have skipped a frame in MediaLatestStore. Acknowledging
    // a newer one also retires its predecessors. Failure frees only its slot.
    if (delivered) state.pending.splice(0, index + 1)
    else state.pending.splice(index, 1)
    const next = state.queuedEvent
    state.queuedEvent = null
    if (next) void state.receive(next, true)
    return true
  }

  scheduleScreencastQualityRestore(session, record, state, generation) {
    if (state.settleTimer) clearTimeout(state.settleTimer)
    state.settleTimer = setTimeout(() => {
      state.settleTimer = null
      if (
        session.screencast !== state ||
        session.screencastGeneration !== generation ||
        session.closing
      )
        return
      void this.applyScreencastQuality(session, record, state, generation, state.baseQuality).catch(
        () => undefined
      )
    }, this.screencastQualitySettleMs)
    state.settleTimer.unref?.()
  }

  observeScreencastBandwidth(session, record, state, generation, frameBytes) {
    const now = this.now()
    const dt = state.lastFrameAt > 0 ? now - state.lastFrameAt : Number.POSITIVE_INFINITY
    state.lastFrameAt = now
    const burstQuality = Math.max(45, state.baseQuality - 20)
    if (frameBytes >= this.screencastBurstBytes && dt <= this.screencastBurstWindowMs) {
      state.burstCount += 1
      if (state.burstCount >= 3 && state.options.quality > burstQuality) {
        void this.applyScreencastQuality(session, record, state, generation, burstQuality).catch(
          () => undefined
        )
      }
    } else {
      state.burstCount = 0
    }
    if (state.options.quality < state.baseQuality) {
      this.scheduleScreencastQualityRestore(session, record, state, generation)
    }
  }

  async applyScreencastQuality(session, record, state, generation, targetQuality) {
    if (state.qualityUpdateInFlight || state.paused) return
    const nextOptions = this.screencastOptions(session, record, targetQuality, {
      adaptiveFloor: true,
    })
    if (state.options.quality === nextOptions.quality) return
    state.qualityUpdateInFlight = true
    try {
      await this.screencastTeardown(() => state.cdp.send("Page.stopScreencast"))
      if (
        session.screencast !== state ||
        session.screencastGeneration !== generation ||
        session.closing
      )
        return
      await state.cdp.send("Page.startScreencast", nextOptions)
      if (session.screencast === state) {
        state.options = nextOptions
        if (nextOptions.quality < state.baseQuality) {
          this.scheduleScreencastQualityRestore(session, record, state, generation)
        }
      }
    } finally {
      state.qualityUpdateInFlight = false
    }
  }

  retireScreencast(session) {
    const state = session.screencast
    session.screencast = null
    if (!state) return null
    if (state.settleTimer) {
      clearTimeout(state.settleTimer)
      state.settleTimer = null
    }
    state.cdp.off("Page.screencastFrame", state.receive)
    state.pending.length = 0
    state.queuedEvent = null
    state.receive = null
    return state
  }

  async screencastTeardown(operation) {
    let timer
    try {
      return await Promise.race([
        Promise.resolve().then(operation),
        new Promise((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new RemoteBrowserError(
                  "browser_screencast_timeout",
                  "Screencast teardown timed out"
                )
              ),
            this.screencastTeardownTimeoutMs
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  async releaseScreencast(state) {
    if (!state) return
    try {
      await this.screencastTeardown(() => state.cdp.send("Page.stopScreencast"))
    } finally {
      // Each capture owns its CDP session. Detach that retired session even
      // when stop stalls; a late completion cannot retire the replacement.
      await this.screencastTeardown(() => state.cdp.detach())
    }
  }

  isScreencastConsumerRetired(sessionId, streamId) {
    return (
      !!streamId &&
      this.requireSession(sessionId).retiredScreencastConsumers?.has(streamId) === true
    )
  }

  async stopScreencastConsumer(sessionId, streamId, onRetired = () => {}) {
    const session = this.requireSession(sessionId)
    if (typeof streamId !== "string" || !streamId || streamId.length > 128)
      throw invalidOption("Invalid streamId")
    const retired = (session.retiredScreencastConsumers ??= new Set())
    retired.add(streamId)
    if (retired.size > 128) retired.delete(retired.values().next().value)
    if (!streamId || session.screencastRequest?.streamId !== streamId) return false
    session.screencastRequest = null
    const stopping = this.stopScreencast(sessionId)
    onRetired()
    await stopping
    return true
  }

  stopScreencast(sessionId) {
    const session = this.requireSession(sessionId)
    this.cancelScreencastResizeTimer(session)
    session.screencastGeneration = (session.screencastGeneration ?? 0) + 1
    // Retire before waiting for any preceding attach/stop operation.
    const state = this.retireScreencast(session)
    session.screencastTask = (session.screencastTask ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.releaseScreencast(state))
    return session.screencastTask
  }

  /**
   * The page a person's input is for: the one in the picture they were looking
   * at. Another page may have come to the front while the input was on its way.
   */
  inputPage(session, { frameSequence, pageId: named }) {
    const shown =
      Number.isInteger(frameSequence) && frameSequence <= (session.screencastSequence ?? 0)
        ? session.framePages?.findLast(({ from }) => from <= frameSequence)
        : undefined
    const pageId = shown?.pageId ?? named
    if (pageId === undefined) return this.activeRecord(session)
    const record = session.pages.get(pageId)
    if (!record) throw new RemoteBrowserError("browser_page_not_found", "Page not found")
    return { pageId, record }
  }

  async dispatchInput(sessionId, input) {
    const session = this.requireSession(sessionId)
    const { pageId, record } = this.inputPage(session, input)
    this.assertNoPendingDialog(session, pageId)
    if (input.kind !== "mouse" && input.kind !== "key") {
      throw new RemoteBrowserError("browser_input_invalid", "Unsupported input kind")
    }
    // The page's own CDP session, attached once: one attach/detach round trip
    // per wheel tick or pointer move was a large share of input latency, and a
    // single session keeps press/release in the order they were sent.
    const cdp = await this.emulationSession(session, record)
    checkControl(session)
    if (input.kind === "mouse") {
      await cdp.send("Input.dispatchMouseEvent", input.payload)
    } else {
      record.humanTyped = true
      session.humanKeyboardInputPages.add(pageId)
      await cdp.send("Input.dispatchKeyEvent", keyEventPayload(input.payload))
    }
  }

  async withControlEpoch(sessionId, epoch, operation) {
    const session = this.requireSession(sessionId, { touch: false })
    checkControl(session, epoch)
    session.controlEpoch = epoch
    const running = controller.run({ epoch }, operation)
    session.controlledOperations.add(running)
    try {
      return await running
    } finally {
      session.controlledOperations.delete(running)
    }
  }

  async cancelAction(sessionId, epoch) {
    const session = this.requireSession(sessionId)
    const takeover = epoch !== undefined
    if (takeover) {
      checkControl(session, epoch)
      session.controlEpoch = epoch
    }
    const records = takeover
      ? [...session.pages.values(), session.actionLane]
      : [this.activeRecord(session).record]
    const settling = takeover ? [...session.controlledOperations] : []
    for (const lane of records) {
      if (lane.pendingDialog) continue
      if (lane.running) {
        lane.running.abort.abort(
          new RemoteBrowserError("browser_action_cancelled", "Action cancelled by controller")
        )
        settling.push(lane.running.done)
      }
    }
    const current = this.addressedRecordOrNull(session)
    // Leave a pending dialog for the new controller to answer.
    if (current && !current.pendingDialog) {
      settling.push(
        current.page.keyboard.press("Escape"),
        current.page.evaluate(() => window.stop())
      )
    }
    await Promise.allSettled(settling)
  }

  async closeSession(sessionId, reason = "closed") {
    const session = this.requireSession(sessionId)
    session.closing = true
    clearTimeout(session.pagesChangedTimer)
    session.submissions.close()
    await this.stopScreencast(sessionId).catch(() => undefined)
    await this.dismissPendingDialog(session)
    this.invalidateSession(sessionId)
    this.clearLoginRefs(sessionId)
    const failures = []
    const cleanup = async (action) => {
      try {
        await action()
      } catch (error) {
        failures.push(error)
      }
    }
    try {
      if (session.kind === "user-chrome") {
        // Disconnect only: the user's browser, window and own tabs stay open.
        await session.downloadCdp?.detach().catch(() => undefined)
        await session.browserCdp?.detach().catch(() => undefined)
        await cleanup(() => session.browser?.close())
      } else {
        await cleanup(() => session.context?.close())
        if (session.ownsBrowser) await cleanup(() => session.browser?.close())
      }
      await cleanup(() => this.fileBridge?.cleanupSession(sessionId))
      if (failures.length) throw failures[0]
    } finally {
      if (this.sessions.get(sessionId) === session) {
        this.sessions.delete(sessionId)
        if (session.profileId && this.profileOwners.get(session.profileId) === sessionId) {
          this.profileOwners.delete(session.profileId)
        }
        this.emit({ type: "session.closed", sessionId, reason })
      }
    }
  }

  /**
   * Erase a persistent profile's user-data directory — the sign-ins and site
   * storage the cloud browser kept for it. Refused while a session has the
   * profile open: Chromium holds the directory, and pulling it out from under
   * a live context corrupts the session rather than signing it out.
   */
  async deleteProfile(profileId) {
    assertProfileId(profileId)
    if (this.profileOwners.has(profileId)) {
      throw new RemoteBrowserError("browser_profile_in_use", "Browser profile is in use")
    }
    const profilePath = path.join(this.profilesRoot, profileId)
    if (path.dirname(profilePath) !== this.profilesRoot) {
      throw new RemoteBrowserError("browser_profile_invalid", "Browser profile id is invalid")
    }
    await fs.rm(profilePath, { recursive: true, force: true })
    return { deleted: true }
  }

  async handleConnectionClosed(session) {
    if (session.closing || session.restarting || this.sessions.get(session.id) !== session) return
    session.closing = true
    clearTimeout(session.pagesChangedTimer)
    session.submissions.close()
    await this.stopScreencast(session.id).catch(() => undefined)
    try {
      await this.dismissPendingDialog(session)
      if (this.sessions.get(session.id) !== session) return
      this.invalidateSession(session.id)
      this.clearLoginRefs(session.id)
      await this.fileBridge?.cleanupSession(session.id)
    } finally {
      if (this.sessions.get(session.id) === session) {
        this.sessions.delete(session.id)
        if (session.profileId && this.profileOwners.get(session.profileId) === session.id) {
          this.profileOwners.delete(session.profileId)
        }
        this.emit({ type: "session.closed", sessionId: session.id, reason: "disconnected" })
      }
    }
  }

  /**
   * Refuse new sessions and stop keeping browsers warm, ahead of `closeAll`:
   * the runtime lets accepted work in the open sessions finish in between.
   */
  beginShutdown() {
    this.shuttingDown = true
    clearInterval(this.reaper)
    this.warmPoolClosed ??= this.warmPool.closeAll()
  }

  /**
   * Runtime shutdown: refuse new sessions, then close every session's browser
   * concurrently so one hung Chromium cannot keep the others alive past the
   * entrypoint's grace period. A launch still in flight (local, user-chrome or
   * cloud) is awaited and closes what it started once it observes
   * `shuttingDown`, so nothing registers after this resolves.
   */
  async closeAll() {
    this.beginShutdown()
    await Promise.allSettled([
      this.warmPoolClosed,
      ...[...this.sessions.keys()].map((sessionId) => this.closeSession(sessionId, "shutdown")),
      ...this.pendingLaunches,
      ...this.pendingCreations.values(),
    ])
  }

  assertNotShuttingDown() {
    if (this.shuttingDown) {
      throw new RemoteBrowserError(
        "browser_runtime_shutting_down",
        "The browser runtime is shutting down"
      )
    }
  }

  async reapExpired(at = this.now()) {
    await this.warmPool.pruneExpired()
    const expired = [...this.sessions.values()]
      .filter(
        (session) =>
          at - session.lastActivityAt >= this.idleTimeoutMs ||
          at - session.createdAt >= this.maxLifetimeMs
      )
      .map((session) => session.id)
    await Promise.allSettled(expired.map((sessionId) => this.closeSession(sessionId, "expired")))
    return expired
  }

  // ---------------------------------------------------------------------------
  // ADR-0201 operations
  // ---------------------------------------------------------------------------

  assertLocalMode(operation) {
    if (this.mode !== "local") {
      throw new RemoteBrowserError(
        "browser_local_only",
        `${operation} is only available in local mode`
      )
    }
  }

  assertKind(session, kinds, operation) {
    if (!kinds.includes(session.kind)) {
      throw new RemoteBrowserError(
        "browser_feature_unsupported",
        `${operation} is not supported by this browser backend`
      )
    }
  }

  pageRecord(session, pageId) {
    if (pageId === undefined || pageId === null) return this.activeRecord(session)
    const record = session.pages.get(pageId)
    if (!record) throw new RemoteBrowserError("browser_page_not_found", "Page not found")
    return { pageId, record, page: record.page }
  }

  requireDownloadOwner(session, downloadId) {
    if (typeof downloadId !== "string" || !downloadId) {
      throw new RemoteBrowserError("browser_download_not_found", "Download not found")
    }
    if (session.downloads) return
    if (!this.fileBridge.listDownloads(session.id).some((item) => item.id === downloadId)) {
      throw new RemoteBrowserError("browser_download_not_found", "Download not found")
    }
  }

  async cancelDownload(sessionId, downloadId) {
    const session = this.requireSession(sessionId)
    this.requireDownloadOwner(session, downloadId)
    if (!session.downloads) {
      throw new RemoteBrowserError(
        "browser_download_not_cancellable",
        "Quarantined downloads are already complete"
      )
    }
    return session.downloads.cancel(downloadId)
  }

  async deleteDownload(sessionId, downloadId) {
    const session = this.requireSession(sessionId)
    this.requireDownloadOwner(session, downloadId)
    if (session.downloads) return session.downloads.delete(downloadId)
    await this.fileBridge.deleteDownload(downloadId)
    return { deleted: true, id: downloadId }
  }

  /**
   * Local: copy a finished download to an absolute path the user chose (never
   * overwriting). Cloud: ADR-0085 semantics — move the quarantined file to a
   * workspace-relative path.
   */
  async saveDownload(sessionId, downloadId, targetPath) {
    const session = this.requireSession(sessionId)
    this.requireDownloadOwner(session, downloadId)
    if (session.downloads) return session.downloads.save(downloadId, targetPath)
    const saved = await this.fileBridge.saveDownload(downloadId, targetPath)
    const summary = { ...saved, backend: "remote" }
    this.emit({ type: "download.updated", sessionId, download: summary })
    return summary
  }

  /**
   * Restart every live launched-Chromium session with a new extension set,
   * reopening each session's tabs at their current URLs.
   */
  async reloadExtensions(extensionPaths) {
    this.assertLocalMode("browser.extensions.reload")
    const paths = absolutePathList(extensionPaths, "extensionPaths", {
      max: MAX_EXTENSIONS,
      forbidComma: true,
    })
    const reloaded = []
    for (const session of [...this.sessions.values()]) {
      if (session.kind !== "local" || session.closing || session.disableExtensions) continue
      await this.restartLocalSession(session, paths)
      reloaded.push(session.id)
    }
    return { reloaded }
  }

  async restartLocalSession(session, extensionPaths) {
    this.assertNotShuttingDown()
    if (session.restarting || session.closing)
      throw invalidOption("Session is already restarting or closing")
    const launch = this.relaunchLocalSession(session, extensionPaths)
    this.pendingLaunches.add(launch)
    try {
      await launch
    } finally {
      this.pendingLaunches.delete(launch)
    }
  }

  async relaunchLocalSession(session, extensionPaths) {
    const records = [...session.pages.entries()]
    const urls = records.map(([, record]) => record.page.url())
    const activeIndex = Math.max(
      0,
      records.findIndex(([pageId]) => pageId === session.activePageId)
    )
    session.restarting = true
    try {
      if (session.screencast) await this.stopScreencast(session.id).catch(() => undefined)
      await this.dismissPendingDialog(session)
      this.invalidateSession(session.id)
      this.clearLoginRefs(session.id)
      await session.downloadCdp?.detach().catch(() => undefined)
      session.downloadCdp = null
      await session.context.close()
      session.pages = new Map()
      session.pageIds = new WeakMap()
      session.activePageId = null
      session.requests.clear()
      session.extensionPaths = extensionPaths
      this.assertNotShuttingDown()
      if (session.closing)
        throw new RemoteBrowserError("browser_session_not_found", "Session was closed")
      await this.launchLocalContext(session)
      if (session.closing)
        throw new RemoteBrowserError("browser_session_not_found", "Session was closed")
      const pageIds = [...session.pages.keys()]
      for (let index = 0; index < urls.length; index += 1) {
        let pageId = pageIds[index]
        if (!pageId) pageId = this.registerPage(session, await session.context.newPage())
        if (!pageId) break
        pageIds[index] = pageId
        const url = urls[index]
        if (!url || url === "about:blank") continue
        try {
          await session.policy.authorize(url, session.grants)
          await session.pages.get(pageId).page.goto(url, { waitUntil: "domcontentloaded" })
        } catch {
          // A tab that cannot be restored (e.g. the removed extension's own
          // page) stays blank rather than failing the whole reload.
        }
      }
      session.activePageId = pageIds[activeIndex] ?? pageIds[0] ?? session.activePageId
    } catch (error) {
      if (!session.closing && this.sessions.get(session.id) === session) {
        await this.closeSession(session.id, "restart_failed").catch(() => undefined)
      } else {
        await session.context?.close().catch(() => undefined)
      }
      throw error
    } finally {
      session.restarting = false
    }
    const screencast = session.screencastRequest
    if (screencast && !this.isScreencastConsumerRetired(session.id, screencast.streamId)) {
      await this.startScreencast(session.id, screencast.onFrame, {
        quality: screencast.quality,
        streamId: screencast.streamId,
      }).catch(() => undefined)
    }
    this.emit({
      type: "extensions.changed",
      sessionId: session.id,
      extensionCount: extensionPaths.length,
    })
    this.schedulePagesChanged(session)
  }

  /** Open an installed extension's popup or options page as a tab. */
  async openExtensionPage(sessionId, { extensionId, page, path: pagePath, activate = true } = {}) {
    this.assertLocalMode("browser.extension.open")
    const session = this.requireSession(sessionId)
    if (session.kind !== "local") {
      throw new RemoteBrowserError(
        "extensions_unsupported_backend",
        "Only Cognia's local Chromium loads Cognia extensions"
      )
    }
    if (typeof extensionId !== "string" || !EXTENSION_ID.test(extensionId)) {
      throw new RemoteBrowserError("extension_not_found", "Extension id is invalid")
    }
    if (page !== "popup" && page !== "options") {
      throw new RemoteBrowserError(
        "browser_option_invalid",
        "Extension page must be popup or options"
      )
    }
    const pathPart = typeof pagePath === "string" ? pagePath.split(/[?#]/)[0] : ""
    if (
      !pathPart ||
      pagePath.length > 512 ||
      /[\\:]/.test(pagePath) ||
      pathPart.startsWith("/") ||
      pathPart.split("/").some((segment) => segment === ".." || segment === "." || segment === "")
    ) {
      throw new RemoteBrowserError("browser_option_invalid", "Extension page path is invalid")
    }
    return this.createPage(sessionId, `chrome-extension://${extensionId}/${pagePath}`, { activate })
  }

  /** Privileged (Rust-only): inject imported cookies. Values are never echoed. */
  async setCookies(sessionId, cookies) {
    this.assertLocalMode("browser.cookies.set")
    const session = this.requireSession(sessionId)
    this.assertKind(session, ["local"], "browser.cookies.set")
    if (!Array.isArray(cookies) || cookies.length > 10_000) {
      throw new RemoteBrowserError("browser_cookie_invalid", "Cookies must be a list")
    }
    const normalized = cookies.map((cookie) => normalizeCookie(cookie))
    // Mark before injecting: a partially applied batch still authenticates.
    // The profile marker is written first so a failed write never leaves
    // imported cookies in the profile unmarked.
    if (normalized.length > 0) {
      await this.markProfileCookiesImported(session)
      session.cookiesImported = true
    }
    let set = 0
    let skipped = 0
    const acceptedIndexes = []
    try {
      await session.context.addCookies(normalized)
      set = normalized.length
      for (let i = 0; i < normalized.length; i += 1) acceptedIndexes.push(i)
    } catch {
      // One malformed cookie rejects the batch; retry individually so every
      // valid cookie still lands, and record exact accepted indices without
      // ever echoing cookie values (F17).
      for (let i = 0; i < normalized.length; i += 1) {
        try {
          await session.context.addCookies([normalized[i]])
          set += 1
          acceptedIndexes.push(i)
        } catch {
          skipped += 1
        }
      }
    }
    return { set, skipped, acceptedIndexes }
  }

  /** Cookie metadata only — values never leave the runtime. */
  async listCookies(sessionId, { domain } = {}) {
    const session = this.requireSession(sessionId)
    const normalized = normalizeCookieDomain(domain)
    const cookies = await session.context.cookies()
    return {
      cookies: cookies
        .filter((cookie) => cookieMatchesDomain(cookie.domain, normalized))
        .map((cookie) => cookieMetadata(cookie)),
    }
  }

  async clearCookies(sessionId, { domain } = {}) {
    const session = this.requireSession(sessionId)
    // Clearing cookies in the user's own Chrome would sign them out of their
    // real profile; only Cognia-owned contexts may be cleared.
    this.assertKind(session, ["local", "cloud"], "browser.cookies.clear")
    const normalized = normalizeCookieDomain(domain)
    const matching = (await session.context.cookies()).filter((cookie) =>
      cookieMatchesClearDomain(cookie.domain, normalized)
    )
    if (normalized) {
      // Clear the target domain, its subdomains, AND any applicable registrable
      // parent-domain cookies (e.g. `.github.com` when signing out of
      // `www.github.com`) in one case-insensitive RegExp (F18).
      const parents = registrableParentDomains(normalized)
      const pattern =
        parents.length > 0
          ? `(^|\\.)${escapeRegExp(normalized)}$|^\\.?(?:${parents.map(escapeRegExp).join("|")})$`
          : `(^|\\.)${escapeRegExp(normalized)}$`
      await session.context.clearCookies({ domain: new RegExp(pattern, "i") })
    } else {
      await session.context.clearCookies()
      // Every cookie is gone, imported ones included: later sessions on this
      // profile no longer need to withhold bodies. This session keeps
      // withholding, since responses it already captured may be authenticated.
      await this.clearProfileCookiesImported(session)
    }
    return { cleared: matching.length }
  }

  cookiesImportedMarkerPath(session) {
    if (session.kind !== "local" || !session.profileId) return null
    return path.join(this.profilesRoot, session.profileId, COOKIES_IMPORTED_MARKER)
  }

  async profileHasImportedCookies(session) {
    const marker = this.cookiesImportedMarkerPath(session)
    if (!marker) return false
    try {
      await fs.lstat(marker)
      return true
    } catch (error) {
      if (error?.code === "ENOENT") return false
      // Unreadable marker state: fail closed.
      return true
    }
  }

  async markProfileCookiesImported(session) {
    const marker = this.cookiesImportedMarkerPath(session)
    if (!marker) return
    await fs.writeFile(marker, `${new Date(this.now()).toISOString()}\n`, { mode: 0o600 })
  }

  async clearProfileCookiesImported(session) {
    const marker = this.cookiesImportedMarkerPath(session)
    if (!marker) return
    await fs.rm(marker, { force: true })
  }

  clearLoginRefs(sessionId, pageId) {
    for (const [ref, target] of this.loginRefs) {
      if (target.sessionId === sessionId && (pageId === undefined || target.pageId === pageId)) {
        this.loginRefs.delete(ref)
      }
    }
  }

  async collectLoginForms(session, pageId, page) {
    this.clearLoginRefs(session.id, pageId)
    const forms = []
    for (const frame of page.frames()) {
      const origin = frameOrigin(frame)
      if (!origin) continue
      let found
      try {
        found = await frame.evaluate(detectLoginFormsInPage, LOGIN_REGISTRY_KEY)
      } catch {
        continue
      }
      for (const form of Array.isArray(found) ? found : []) {
        const entry = { sessionId: session.id, pageId, frame, origin }
        const ref = this.createId()
        const passwordRef = this.createId()
        this.loginRefs.set(ref, { ...entry, key: form.key })
        this.loginRefs.set(passwordRef, { ...entry, key: `${form.key}:p` })
        let usernameRef
        if (form.hasUsername) {
          usernameRef = this.createId()
          this.loginRefs.set(usernameRef, { ...entry, key: `${form.key}:u` })
        }
        forms.push({
          ref,
          ...(usernameRef ? { usernameRef } : {}),
          passwordRef,
          origin,
          frame,
          key: form.key,
          main: frame === pageMainFrame(page),
        })
      }
    }
    return forms
  }

  async detectLoginForms(sessionId, { pageId } = {}) {
    const session = this.requireSession(sessionId)
    this.assertNoPendingDialog(session, pageId)
    const target = this.pageRecord(session, pageId)
    const forms = await this.collectLoginForms(session, target.pageId, target.page)
    return {
      forms: forms.map(({ ref, usernameRef, passwordRef, origin }) => ({
        ref,
        ...(usernameRef ? { usernameRef } : {}),
        passwordRef,
        origin,
      })),
    }
  }

  async resolveLoginElement(frame, key) {
    const handle = await frame.evaluateHandle(resolveLoginRegistryEntry, {
      registryKey: LOGIN_REGISTRY_KEY,
      key,
    })
    const element = handle.asElement()
    if (!element) {
      await handle.dispose()
      return null
    }
    return element
  }

  /**
   * Privileged (Rust-only): fill a login form with a vault credential. Only
   * forms in frames of the page's own origin (or the explicit `origin` Rust
   * matched the credential against) are eligible, so a cross-origin iframe
   * never receives a password. Returns only `{filled, username}`.
   */
  async fillCredential(sessionId, { pageId, username, password, origin } = {}) {
    this.assertLocalMode("browser.credential.fill")
    const session = this.requireSession(sessionId)
    this.assertNoPendingDialog(session, pageId)
    if (typeof password !== "string" || !password) {
      throw new RemoteBrowserError("browser_credential_invalid", "A password is required")
    }
    const user = typeof username === "string" ? username : ""
    const target = this.pageRecord(session, pageId)
    let expectedOrigin = frameOrigin(pageMainFrame(target.page))
    if (origin !== undefined && origin !== null) {
      // Rust sends the origin it matched the vault credential against; only a
      // frame whose origin equals it exactly may receive the password.
      let parsed = null
      try {
        parsed = typeof origin === "string" && origin ? new URL(origin).origin : null
      } catch {
        parsed = null
      }
      if (!parsed || parsed === "null") {
        throw new RemoteBrowserError("browser_credential_invalid", "Credential origin is invalid")
      }
      expectedOrigin = parsed
    }
    if (!expectedOrigin) return { filled: false, username: null, reason: "no_login_form" }
    const detected = await this.collectLoginForms(session, target.pageId, target.page)
    const forms = detected.filter((form) => form.origin === expectedOrigin)
    forms.sort((left, right) => Number(right.main) - Number(left.main))
    const form = forms[0]
    if (!form) {
      return {
        filled: false,
        username: null,
        reason: detected.length > 0 ? "origin_mismatch" : "no_login_form",
      }
    }
    const passwordElement = await this.resolveLoginElement(form.frame, `${form.key}:p`)
    if (!passwordElement) return { filled: false, username: null, reason: "no_login_form" }
    try {
      if (form.usernameRef && user) {
        const usernameElement = await this.resolveLoginElement(form.frame, `${form.key}:u`)
        if (usernameElement) {
          try {
            await usernameElement.fill(user)
          } finally {
            await usernameElement.dispose()
          }
        }
      }
      await passwordElement.fill(password)
    } catch {
      // Never rethrow Playwright's ElementHandle.fill error: its Call log can
      // embed the raw password string (F15).
      return { filled: false, username: null, reason: "fill_failed" }
    } finally {
      await passwordElement.dispose()
    }
    // Diagnostics captured after a credential fill are redacted on this page
    // like after human keyboard input, without poisoning sibling tabs.
    target.record.credentialFilled = true
    session.humanKeyboardInputPages.add(target.pageId)
    return { filled: true, username: user }
  }

  /**
   * Print the page through CDP `Page.printToPDF`, which works for headed and
   * headless Chromium alike. Local: saved into the downloads directory and
   * tracked as a completed download. Cloud: quarantined like any download.
   */
  async pdf(sessionId, options = {}) {
    const session = this.requireSession(sessionId)
    this.assertNoPendingDialog(session, options.pageId)
    const { page } = this.pageRecord(session, options.pageId)
    const params = {
      transferMode: "ReturnAsBase64",
      landscape: options.landscape === true,
      printBackground: options.printBackground !== false,
      preferCSSPageSize: options.preferCSSPageSize === true,
    }
    const scale = finiteInRange(options.scale, 0.1, 2, "scale")
    if (scale !== undefined) params.scale = scale
    for (const [field, max] of [
      ["paperWidth", 100],
      ["paperHeight", 100],
      ["marginTop", 20],
      ["marginBottom", 20],
      ["marginLeft", 20],
      ["marginRight", 20],
    ]) {
      const value = finiteInRange(options[field], 0, max, field)
      if (value !== undefined) params[field] = value
    }
    if (typeof options.pageRanges === "string") {
      if (!/^[\d\s,-]*$/.test(options.pageRanges)) {
        throw new RemoteBrowserError("browser_option_invalid", "pageRanges is invalid")
      }
      params.pageRanges = options.pageRanges
    }
    const cdp = await session.context.newCDPSession(page)
    let result
    try {
      result = await cdp.send("Page.printToPDF", params)
    } finally {
      await cdp.detach().catch(() => undefined)
    }
    const bytes = Buffer.from(result?.data ?? "", "base64")
    const title = await page.title().catch(() => "")
    let fallback = "page"
    try {
      fallback = new URL(page.url()).hostname || "page"
    } catch {
      // keep "page"
    }
    let filename = safeFilename(
      typeof options.filename === "string" && options.filename ? options.filename : title,
      fallback
    )
    if (!filename.toLowerCase().endsWith(".pdf")) filename = `${filename}.pdf`
    if (session.downloads) {
      const filePath = await reserveUniquePath(session.downloadsDir, filename)
      await fs.writeFile(filePath, bytes)
      const download = await session.downloads.addCompletedFile({ filePath, url: page.url() })
      return { path: filePath, download }
    }
    const quarantined = await this.fileBridge.quarantineDownload(sessionId, filename, bytes)
    const download = { ...quarantined, backend: "remote" }
    this.emit({ type: "download.updated", sessionId, download })
    return { download }
  }

  async emulationSession(session, record) {
    if (!record.emulationCdpReady) {
      record.emulationCdpReady = session.context.newCDPSession(record.page).then(
        (cdp) => {
          record.emulationCdp = cdp
          return cdp
        },
        (error) => {
          record.emulationCdpReady = null
          throw error
        }
      )
    }
    return record.emulationCdpReady
  }

  /**
   * Page-scoped device emulation. Overrides live on a dedicated CDP session
   * per page (CDP drops them when that session detaches, which is how
   * `reset` clears them), so emulating in the user's Chrome never leaks into
   * the user's own tabs.
   */
  async emulate(sessionId, options = {}) {
    this.assertSessionOperation(sessionId, "browser.emulate", { ...options, sessionId })
    const session = this.requireSession(sessionId)
    this.assertNoPendingDialog(session, options.pageId)
    const { page, record } = this.pageRecord(session, options.pageId)
    const applied = []
    if (options.synchronizeFrame !== undefined) {
      this.assertLocalMode("browser.viewport-synchronize")
      if (typeof options.synchronizeFrame !== "boolean") {
        throw new RemoteBrowserError("browser_option_invalid", "synchronizeFrame must be a boolean")
      }
      if (options.synchronizeFrame && session.pages.get(session.activePageId) !== record) {
        throw new RemoteBrowserError("browser_page_not_active", "The requested page is not active")
      }
    }
    if (options.reset === true) {
      this.cancelScreencastResizeTimer(session)
      if (record.emulationCdpReady) {
        const cdp = await record.emulationCdpReady.catch(() => null)
        await cdp?.detach().catch(() => undefined)
        record.emulationCdpReady = null
        record.emulationCdp = null
      }
      await page.setViewportSize(session.viewport ?? this.viewport)
      record.viewportRevision = (record.viewportRevision ?? 0) + 1
      delete record.presentationScale
      await this.updateScreencastViewport(session, record)
      await page.emulateMedia({ colorScheme: null })
      return { ok: true, applied: ["reset"] }
    }
    let device = null
    if (options.device !== undefined) {
      device = typeof options.device === "string" ? this.devices[options.device] : undefined
      if (!device) throw new RemoteBrowserError("browser_device_unknown", "Unknown device")
    }
    const viewport =
      options.viewport !== undefined
        ? clampViewport(
            options.viewport,
            this.viewport,
            this.mode === "local" ? { min: 1, width: 8192, height: 8192 } : undefined
          )
        : device?.viewport
          ? clampViewport(device.viewport, this.viewport)
          : null
    const deviceScaleFactor = options.viewport?.deviceScaleFactor
    const fitToWidth = options.viewport?.fitToWidth
    if (fitToWidth !== undefined) {
      this.assertLocalMode("browser.fit-to-width")
      if (typeof fitToWidth !== "boolean")
        throw new RemoteBrowserError("browser_option_invalid", "fitToWidth must be a boolean")
      record.fitToWidth = fitToWidth
      record.fitReset = fitToWidth
    }
    if (
      deviceScaleFactor !== undefined &&
      (typeof deviceScaleFactor !== "number" ||
        !Number.isFinite(deviceScaleFactor) ||
        deviceScaleFactor < 0.5 ||
        deviceScaleFactor > 4)
    )
      throw new RemoteBrowserError(
        "browser_option_invalid",
        "deviceScaleFactor must be between 0.5 and 4"
      )
    const userAgent = options.userAgent ?? device?.userAgent
    if (userAgent !== undefined && (typeof userAgent !== "string" || userAgent.length > 1024)) {
      throw new RemoteBrowserError("browser_option_invalid", "userAgent is invalid")
    }
    if (options.locale !== undefined) {
      try {
        Intl.getCanonicalLocales(options.locale)
      } catch {
        throw new RemoteBrowserError("browser_option_invalid", "locale is invalid")
      }
    }
    if (options.timezone !== undefined) {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: options.timezone })
      } catch {
        throw new RemoteBrowserError("browser_option_invalid", "timezone is invalid")
      }
    }
    if (
      options.colorScheme !== undefined &&
      !["light", "dark", "no-preference", null].includes(options.colorScheme)
    ) {
      throw new RemoteBrowserError("browser_option_invalid", "colorScheme is invalid")
    }
    let geolocation = null
    if (options.geolocation !== undefined && options.geolocation !== null) {
      geolocation = {
        latitude: finiteInRange(options.geolocation.latitude, -90, 90, "latitude"),
        longitude: finiteInRange(options.geolocation.longitude, -180, 180, "longitude"),
        accuracy: finiteInRange(options.geolocation.accuracy ?? 0, 0, 100_000, "accuracy"),
      }
      if (geolocation.latitude === undefined || geolocation.longitude === undefined) {
        throw new RemoteBrowserError("browser_option_invalid", "geolocation is invalid")
      }
    }
    if (options.offline !== undefined && typeof options.offline !== "boolean") {
      throw new RemoteBrowserError("browser_option_invalid", "offline must be a boolean")
    }

    const previousScale = record.presentationScale ?? session.renderScale ?? 1
    if (viewport) {
      await page.setViewportSize(viewport)
      applied.push("viewport")
    }
    const needsCdp =
      device ||
      deviceScaleFactor !== undefined ||
      userAgent !== undefined ||
      options.locale !== undefined ||
      options.timezone !== undefined ||
      geolocation ||
      options.offline !== undefined
    const cdp = needsCdp ? await this.emulationSession(session, record) : null
    if (viewport && (device || deviceScaleFactor !== undefined)) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: deviceScaleFactor ?? (Number(device?.deviceScaleFactor) || 1),
        mobile: device?.isMobile === true,
      })
      record.presentationScale = deviceScaleFactor ?? (Number(device?.deviceScaleFactor) || 1)
    }
    const nextScale = record.presentationScale ?? session.renderScale ?? 1
    const scaleChanged = previousScale !== nextScale
    const now = this.now()
    const rapidResize =
      Boolean(viewport) &&
      typeof record.lastResizeAt === "number" &&
      now - record.lastResizeAt < FIT_CHECK_INTERVAL_MS
    if (viewport) {
      record.viewportRevision = (record.viewportRevision ?? 0) + 1
      record.lastResizeAt = now
    }
    if (fitToWidth) {
      if (rapidResize && !scaleChanged) this.scheduleFitCheck(session, record)
      else await this.applyFitToWidth(session, record)
    }
    if (device && viewport) {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: device.hasTouch === true })
      applied.push("device")
    }
    if (userAgent !== undefined) {
      await cdp.send("Emulation.setUserAgentOverride", {
        userAgent,
        ...(options.locale ? { acceptLanguage: options.locale } : {}),
      })
      applied.push("userAgent")
    }
    if (options.locale !== undefined) {
      await cdp.send("Emulation.setLocaleOverride", { locale: options.locale })
      applied.push("locale")
    }
    if (options.timezone !== undefined) {
      await cdp.send("Emulation.setTimezoneOverride", { timezoneId: options.timezone })
      applied.push("timezone")
    }
    if (options.colorScheme !== undefined) {
      await page.emulateMedia({ colorScheme: options.colorScheme })
      applied.push("colorScheme")
    }
    if (geolocation) {
      if (session.kind !== "user-chrome") {
        const origin = frameOrigin(pageMainFrame(page))
        if (origin) {
          await session.context.grantPermissions(["geolocation"], { origin }).catch(() => undefined)
        }
      }
      await cdp.send("Emulation.setGeolocationOverride", geolocation)
      applied.push("geolocation")
    }
    if (options.offline !== undefined) {
      await cdp.send("Network.emulateNetworkConditions", {
        offline: options.offline,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      })
      applied.push("offline")
    }
    if (options.synchronizeFrame === true) {
      const request = session.screencastRequest
      // Retire the old stream before taking the fence. Even an unchanged
      // viewport needs a fresh damage frame when a pane returns to this page.
      if (session.pages.get(session.activePageId) !== record)
        throw new RemoteBrowserError("browser_page_not_active", "The requested page is not active")
      await this.stopScreencast(sessionId).catch(() => undefined)
      const frameSequence = session.screencastSequence ?? 0
      if (
        request &&
        session.screencastRequest === request &&
        session.pages.get(session.activePageId) === record
      ) {
        await this.startScreencast(sessionId, request.onFrame, { quality: request.quality })
      }
      return { ok: true, applied, frameSequence }
    }
    if (viewport) {
      if (scaleChanged || device) {
        this.cancelScreencastResizeTimer(session)
        await this.updateScreencastViewport(session, record)
      } else {
        await this.scheduleScreencastViewportUpdate(session, record)
      }
    }
    return { ok: true, applied }
  }

  async storageEvaluate(session, pageId, fn, argument) {
    this.assertNoPendingDialog(session, pageId)
    const { page } = this.pageRecord(session, pageId)
    try {
      return await pageMainFrame(page).evaluate(fn, argument)
    } catch (error) {
      throw new RemoteBrowserError(
        "browser_storage_unavailable",
        error instanceof Error ? error.message : String(error),
        { cause: error }
      )
    }
  }

  /**
   * Read web storage. Refused for user-chrome (the user's real profile). A
   * local session returns values only for loopback origins; elsewhere it
   * returns keys with every value withheld (`valuesWithheld: true`), since a
   * public site's storage routinely holds session tokens.
   */
  async storageGet(sessionId, { area, key, pageId } = {}) {
    const session = this.requireSession(sessionId)
    this.assertKind(session, ["local", "cloud"], "browser.storage.get")
    if (key !== undefined && typeof key !== "string") {
      throw new RemoteBrowserError("browser_storage_invalid", "Storage key must be a string")
    }
    const result = await this.storageEvaluate(session, pageId, readStorageInPage, {
      area: storageArea(area),
      ...(typeof key === "string" ? { key } : {}),
    })
    if (session.kind !== "local" || isLoopbackOrigin(result?.origin)) return result
    if (typeof key === "string") {
      return {
        origin: result?.origin,
        key,
        value: null,
        exists: result?.value !== null && result?.value !== undefined,
        valuesWithheld: true,
      }
    }
    const keys = Object.keys(result?.entries ?? {})
    return {
      origin: result?.origin,
      keys,
      entries: Object.fromEntries(keys.map((name) => [name, null])),
      valuesWithheld: true,
    }
  }

  async storageSet(sessionId, { area, key, value, pageId } = {}) {
    const session = this.requireSession(sessionId)
    if (typeof key !== "string" || !key || key.length > 1024) {
      throw new RemoteBrowserError("browser_storage_invalid", "Storage key is invalid")
    }
    const text = typeof value === "string" ? value : JSON.stringify(value ?? null)
    if (text.length > 5 * 1024 * 1024) {
      throw new RemoteBrowserError("browser_storage_invalid", "Storage value is too large")
    }
    return this.storageEvaluate(session, pageId, writeStorageInPage, {
      area: storageArea(area),
      key,
      value: text,
    })
  }

  async storageClear(sessionId, { area, pageId } = {}) {
    const session = this.requireSession(sessionId)
    return this.storageEvaluate(session, pageId, clearStorageInPage, { area: storageArea(area) })
  }

  /**
   * Details of one request listed by `browser.network`: headers with
   * credentials redacted and the response body truncated to 64 KB. After
   * human keyboard input (or a credential fill) bodies are withheld and the
   * URL query dropped, matching the network log's redaction. After imported
   * cookies were set on the session, bodies are withheld too: responses may
   * then carry the user's authenticated data.
   */
  async networkRequest(sessionId, requestId) {
    const session = this.requireSession(sessionId)
    const entry = typeof requestId === "string" ? session.requests.get(requestId) : undefined
    if (!entry) throw new RemoteBrowserError("browser_request_not_found", "Request not found")
    const target = pageTarget.getStore()
    if (
      target &&
      target.sessionId === session.id &&
      entry.pageId &&
      target.pageId !== entry.pageId
    ) {
      throw new RemoteBrowserError("browser_request_not_found", "Request not found")
    }
    const { request, response } = entry
    const redacted = Boolean(entry.redactedAtCapture) || this.isPageRedacted(session, entry.pageId)
    const withholdBody = redacted || session.cookiesImported
    const url = new URL(request.url())
    if (redacted) {
      url.search = ""
      url.hash = ""
    }
    const requestHeaders = await (
      typeof request.allHeaders === "function"
        ? request.allHeaders()
        : Promise.resolve(request.headers?.() ?? {})
    ).catch(() => request.headers?.() ?? {})
    const responseHeaders = await (
      typeof response.allHeaders === "function"
        ? response.allHeaders()
        : Promise.resolve(response.headers?.() ?? {})
    ).catch(() => response.headers?.() ?? {})
    let body = { body: null, bodyEncoding: null, truncated: false, bodyBytes: 0 }
    if (!withholdBody) {
      const bytes = await response.body().catch(() => null)
      const contentType = Object.entries(responseHeaders).find(
        ([name]) => name.toLowerCase() === "content-type"
      )?.[1]
      body = encodeBody(bytes, contentType)
    }
    return {
      id: requestId,
      url: url.toString(),
      method: request.method(),
      status: response.status(),
      requestHeaders: redactHeaders(requestHeaders),
      responseHeaders: redactHeaders(responseHeaders),
      ...body,
      ...(withholdBody ? { bodyRedacted: true } : {}),
    }
  }

  /**
   * user-chrome: close every tab this session opened (and popups those tabs
   * opened); the user's own tabs and the browser stay untouched.
   */
  async finalizeTabs(sessionId) {
    const session = this.requireSession(sessionId)
    this.assertKind(session, ["user-chrome"], "browser.tabs.finalize")
    await this.stopScreencast(sessionId).catch(() => undefined)
    await this.dismissPendingDialog(session)
    let closed = 0
    for (const record of [...session.pages.values()]) {
      try {
        await record.page.close()
        closed += 1
      } catch {
        // Already closed by the user.
      }
    }
    return { closed }
  }

  /**
   * Run `operation` with every unaddressed page lookup inside it resolving to
   * `pageId` (see `pageTarget`). The runtime server wraps an operation whose
   * payload names a `pageId` in this.
   */
  withPageTarget(sessionId, pageId, operation) {
    return pageTarget.run({ sessionId, pageId }, operation)
  }

  /**
   * The page an operation acts on: the one it addressed (`withPageTarget`),
   * else the page in front.
   */
  activeRecord(session) {
    const target = pageTarget.getStore()
    const addressed = Boolean(target && target.sessionId === session.id)
    const pageId = addressed ? target.pageId : session.activePageId
    const record = pageId ? session.pages.get(pageId) : null
    if (!record) {
      throw new RemoteBrowserError(
        "browser_page_not_found",
        addressed ? "Page not found" : "No active page"
      )
    }
    return { pageId, record, page: record.page }
  }

  /** `activeRecord`'s record, or null when the session has no such page. */
  addressedRecordOrNull(session) {
    try {
      return this.activeRecord(session).record
    } catch {
      return null
    }
  }

  /**
   * Refuse while the page an operation acts on (`pageId`, else the addressed
   * or front page) is held by a dialog. A dialog on another tab is that tab's
   * business.
   */
  assertNoPendingDialog(session, pageId) {
    const record =
      pageId === undefined || pageId === null
        ? this.addressedRecordOrNull(session)
        : session.pages.get(pageId)
    if (record?.pendingDialog) {
      throw new RemoteBrowserError(
        "browser_dialog_pending",
        "Handle the pending browser dialog before performing another action"
      )
    }
  }

  async resolveTarget(session, reference) {
    const { pageId, record } = this.activeRecord(session)
    const target = this.references.get(String(reference ?? ""))
    if (
      !target ||
      target.sessionId !== session.id ||
      target.pageId !== pageId ||
      target.generation !== record.generation
    ) {
      throw new RemoteBrowserError("browser_stale_ref", "Browser reference is stale")
    }
    const handle = await target.frame.evaluateHandle(
      (ref) => window.__cogniaOverlay.resolveRef(ref),
      target.nativeRef
    )
    if (this.references.get(reference) !== target) {
      await handle.dispose()
      throw new RemoteBrowserError("browser_stale_ref", "Browser reference is stale")
    }
    const element = handle.asElement()
    if (!element) {
      await handle.dispose()
      throw new RemoteBrowserError("browser_invalid_target", "Browser ref is not an element")
    }
    return {
      element,
      generation: record.generation,
      dispose: () => handle.dispose(),
    }
  }

  /**
   * Run one dialog-aware action on `lane` — the addressed (else front) page's,
   * or `session.actionLane` for an action no page exists for yet. One action
   * at a time per lane: two tabs can each run one, a tab cannot run two.
   */
  async runActionWithDialog(session, generation, action, lane = this.activeRecord(session).record) {
    if (lane.pendingDialog) {
      throw new RemoteBrowserError(
        "browser_dialog_pending",
        "Handle the pending browser dialog before performing another action"
      )
    }
    if (lane.actionInFlight) {
      throw new RemoteBrowserError(
        "browser_action_in_progress",
        "Another browser action is still in progress"
      )
    }
    checkControl(session)
    lane.actionInFlight = true
    let resolveDialog
    const dialogPromise = new Promise((resolve) => {
      resolveDialog = resolve
    })
    lane.dialogWaiters.add(resolveDialog)
    const abort = new AbortController()
    const actionPromise = Promise.resolve().then(() => {
      checkControl(session)
      abort.signal.throwIfAborted()
      return action(abort.signal)
    })
    const completion = Promise.race([
      actionPromise.then((result) => ({ kind: "action", result })),
      dialogPromise.then((pending) => ({ kind: "dialog", pending })),
    ])
    lane.running = { abort, done: completion }
    let keepActionInFlight = false
    try {
      const outcome = await completion
      if (outcome.kind === "dialog") {
        outcome.pending.lane = lane
        lane.pendingAction = actionPromise
        keepActionInFlight = true
        void actionPromise.catch(() => undefined)
        return {
          ok: true,
          error: null,
          generation,
          dialogPending: true,
          dialog: outcome.pending.metadata,
        }
      }
      return outcome.result
    } catch (error) {
      if (abort.signal.aborted) throw abort.signal.reason
      throw error
    } finally {
      lane.running = null
      lane.dialogWaiters.delete(resolveDialog)
      if (!keepActionInFlight) lane.actionInFlight = false
    }
  }

  /** Dismiss `pageId`'s pending dialog, or every tab's when no page is named. */
  async dismissPendingDialog(session, pageId) {
    // Read synchronously: a closing page leaves `session.pages` right after this call starts.
    const records = pageId ? [session.pages.get(pageId)] : [...session.pages.values()]
    await Promise.allSettled(
      records.map(async (record) => {
        const pending = record?.pendingDialog
        if (!pending) return
        const lane = pending.lane
        try {
          await pending.dialog.dismiss()
          if (lane?.pendingAction) await Promise.allSettled([lane.pendingAction])
        } finally {
          if (record.pendingDialog === pending) record.pendingDialog = null
          if (lane) {
            lane.pendingAction = null
            lane.actionInFlight = false
          }
        }
      })
    )
  }

  requireSession(sessionId, { touch = true } = {}) {
    const session = this.sessions.get(sessionId)
    if (!session) throw new RemoteBrowserError("browser_session_not_found", "Session not found")
    if (touch) session.lastActivityAt = this.now()
    return session
  }

  invalidatePage(sessionId, pageId) {
    for (const [reference, target] of this.references) {
      if (target.sessionId === sessionId && target.pageId === pageId)
        this.references.delete(reference)
    }
  }

  invalidateSession(sessionId) {
    for (const [reference, target] of this.references) {
      if (target.sessionId === sessionId) this.references.delete(reference)
    }
  }
}
