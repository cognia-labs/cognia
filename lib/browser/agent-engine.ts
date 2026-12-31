/**
 * Agent-facing browser engine abstraction (ADR-0055). Four engines sit behind
 * one router (ADR-0201): the embedded webview, the desktop's local Chromium
 * and the user's own Chrome (both the workspace-runtime service on loopback),
 * and the cloud WorkspaceRuntime Chromium (ADR-0085). The TARGET URL's trust
 * tier (`resolveTrustTier`) decides routing and whether page content must be
 * treated as untrusted.
 */
import { withTimeout } from "@cognia/primitives"

import { emitAgentActivity } from "@/lib/browser/agent-activity"
import { browserClient } from "@/lib/browser/client"
import { bestLocalDesktopBackend } from "@/lib/browser/backend-availability"
import {
  embeddedDownloadToSummary,
  EMBEDDED_DOWNLOAD_EVENT,
  type EmbeddedDownloadEvent,
} from "@/lib/browser/downloads-client"
import type { BrowserExtension } from "@/lib/browser/extensions-client"
import { isUserChromeBrowser, localBrowser } from "@/lib/browser/local-client"
import { extensionBindingStateFor, extensionEngineFor } from "@/lib/browser/extension-engine"
import { LocalChromiumEngine, type LocalEngineBackend } from "@/lib/browser/local-chromium-engine"
import { fillCredential } from "@/lib/browser/passwords"
import {
  chatPageOwner,
  ensureSharedLocalBrowser,
  ownedPageEngine,
  sharedLocalBrowserStore,
} from "@/lib/browser/shared-local-browser"
import { getActivePaneRect } from "@/lib/browser/pane-rect"
import type { RecordedTarget } from "@/lib/browser/recording/protocol"
import { SnapshotCache } from "@/lib/browser/snapshot-cache"
import { isTauri, transport } from "@/lib/tauri"
import { onTauriEvent } from "@/lib/tauri/events"
import {
  BrowserSessionError,
  type BrowserPageSummary,
  type BrowserDownloadSummary,
} from "@/lib/browser/session-types"
import { decodeSubSession } from "@/lib/ai/agent/team/session-id"
import { getRuntimeTargetScopeKey } from "@/lib/runtime/runtime-target-context"
import { RemoteChromiumEngine, REMOTE_BROWSER_APPROVAL_OPERATIONS } from "./remote-chromium-engine"
import { detectHostProfile, type HostProfile } from "@/lib/platform/capabilities"
import {
  BROWSER_EVENTS,
  credentialFilledEvaluateRefusal,
  resolveTrustTier,
  type BrowserActionResult,
  type BrowserSnapshotDirty,
  type EvaluateResult,
  type SnapshotOptions,
  type TrustTier,
} from "@/lib/browser/protocol"
import type {
  BrowserActAtAction,
  BrowserActAtArgs,
  BrowserCookieClearResult,
  BrowserCookieMeta,
  BrowserCredentialFillArgs,
  BrowserCredentialFillResult,
  BrowserDownloadDeleteResult,
  BrowserEmulateOptions,
  BrowserEmulateResult,
  BrowserEngine,
  BrowserEngineBackend,
  BrowserLoginForm,
  BrowserMutationResult,
  BrowserNetworkRequestDetail,
  BrowserPdfOptions,
  BrowserPdfResult,
  BrowserScreenshot,
  BrowserStorageArea,
  BrowserStorageResult,
  BrowserTabsFinalizeResult,
  EngineBackendPreference,
  EvaluateOptions,
  FindOptions,
  HandleDialogArgs,
  NetworkIdleOptions,
  ScreenshotOptions,
  ScrollArgs,
  WaitForLoadOptions,
  WaitForOptions,
  WaitForResult,
} from "@cognia/plugin-contract/lib/browser/agent-engine"
export type {
  BrowserActAtAction,
  BrowserActAtArgs,
  BrowserCookieClearResult,
  BrowserCookieMeta,
  BrowserCredentialFillArgs,
  BrowserCredentialFillResult,
  BrowserDownloadDeleteResult,
  BrowserEmulateOptions,
  BrowserEmulateResult,
  BrowserEngine,
  BrowserEngineBackend,
  BrowserLoginForm,
  BrowserMutationResult,
  BrowserNetworkRequestDetail,
  BrowserNetworkRule,
  BrowserNetworkRulesArgs,
  BrowserNetworkRulesResult,
  BrowserNetworkRuleState,
  BrowserPdfOptions,
  BrowserPdfResult,
  BrowserRecordedStep,
  BrowserRecordingsArgs,
  BrowserRecordingsResult,
  BrowserRecordingSummary,
  BrowserScreenshot,
  BrowserStorageArea,
  BrowserStorageResult,
  BrowserTabsFinalizeResult,
  BrowserZoomResult,
  EngineBackendPreference,
  EvaluateOptions,
  FindOptions,
  HandleDialogArgs,
  NetworkIdleOptions,
  ScreenshotOptions,
  ScrollArgs,
  WaitForLoadOptions,
  WaitForOptions,
  WaitForResult,
} from "@cognia/plugin-contract/lib/browser/agent-engine"

/** Re-exported: credential-header redaction lives with the wire types. */
export { redactNetworkHeaders } from "@/lib/browser/protocol"

/** A target without a fragment accepts anchors. Explicit SPA routes must match. */
function sameUrl(a: string, b: string, compareHash = true): boolean {
  const norm = (u: string) => {
    try {
      const p = new URL(u)
      const hash = compareHash ? p.hash : ""
      p.hash = ""
      return p.toString().replace(/\/$/, "") + hash
    } catch {
      return u
    }
  }
  return norm(a) === norm(b)
}

/**
 * Poll `check` until it returns the desired truthiness (`appear` → true,
 * `disappear` → false) or the timeout elapses. Shared by the text/selector
 * waits.
 */
async function pollUntil(
  check: () => Promise<boolean>,
  opts: WaitForOptions
): Promise<WaitForResult> {
  const mode = opts.mode ?? "appear"
  const timeoutMs = opts.timeoutMs ?? 5000
  const intervalMs = opts.intervalMs ?? 200
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const has = await check()
    if ((mode === "appear" && has) || (mode === "disappear" && !has)) {
      return { ok: true, timedOut: false }
    }
    if (Date.now() >= deadline) return { ok: false, timedOut: true }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
}

/**
 * Process-wide snapshot cache for the single embedded pane (ADR-0127), fed by
 * the overlay's `browser://snapshot` invalidation marker. Module-scoped so
 * every `EmbeddedEngine` instance (the router creates them per call) shares
 * one cache and one listener; `resetEmbeddedSnapshotCache()` is the test seam.
 */
const embeddedSnapshotCache = new SnapshotCache()
let snapshotInvalidationInstalled = false
// A walk begun before a mutation or a newer walk cannot make the cache clean.
let snapshotRevision = 0
function invalidateEmbeddedSnapshot() {
  snapshotRevision++
  embeddedSnapshotCache.markDirty()
}

function installSnapshotInvalidation(): void {
  if (snapshotInvalidationInstalled || !isTauri()) return
  snapshotInvalidationInstalled = true
  void onTauriEvent<BrowserSnapshotDirty>(BROWSER_EVENTS.snapshot, () => {
    invalidateEmbeddedSnapshot()
  }).catch(() => {
    // No event plane (headless / web): the cache stays conservative — every
    // engine mutation still invalidates it, and `fresh` bypasses it.
    snapshotInvalidationInstalled = false
  })
}

/** Test seam: forget the cached snapshot and its listener registration. */
export function resetEmbeddedSnapshotCache(): void {
  snapshotRevision++
  embeddedSnapshotCache.clear()
  snapshotInvalidationInstalled = false
}

/** Test seam: the snapshot cache's hit / miss counters. */
export function embeddedSnapshotCacheStats() {
  return embeddedSnapshotCache.getStats()
}

/**
 * What the embedded webview cannot do, and what can.
 *
 * These are real gaps, not stubs: a single always-on-top child webview has no
 * tabs, no OS drag source, no native dialog channel, no file-chooser hook, no
 * print-to-PDF, no emulation, no cookie jar introspection, no response bodies
 * and no extension runtime, and it can only be captured at its own viewport
 * rect. They are declared once so the refusal a model reads always says *why*
 * and *what enables it* — a bare "not supported" left the model retrying, and
 * left the human with no idea that a setting existed.
 *
 * Per working rule 7 this is the type-level half of that dormancy; the UI half
 * is the disabled control with a stated reason, and the test half pins this
 * list against the methods that throw.
 */
export const EMBEDDED_UNSUPPORTED_FEATURES = {
  createPage: "Creating pages",
  closePage: "Closing the preview's only page",
  drag: "Drag and drop",
  handleDialog: "Native dialogs",
  setFiles: "File upload",
  scopedScreenshot: "Scoped screenshots",
  pdf: "Printing to PDF",
  emulate: "Device and network emulation",
  listCookies: "Listing cookies",
  networkRequest: "Request and response details",
  detectLoginForms: "Login form detection",
  extensions: "Chrome extensions",
  finalizeTabs: "Finalizing agent tabs",
  downloadControl: "Cancelling, deleting or copying downloads",
} as const

export type EmbeddedUnsupportedFeature = keyof typeof EMBEDDED_UNSUPPORTED_FEATURES

/** The refusal text for one of them, including the way out. */
export function embeddedUnsupportedMessage(feature: EmbeddedUnsupportedFeature): string {
  const refusal = `${EMBEDDED_UNSUPPORTED_FEATURES[feature]} is not supported by the embedded browser.`
  if (feature === "finalizeTabs")
    return `${refusal} Only the user-chrome and extension backends can finalize their own tabs.`
  const local =
    'Install local Chromium in Settings → Browser and call browser_open with backend "local-chromium".'
  const cloud = [
    "createPage",
    "closePage",
    "drag",
    "handleDialog",
    "setFiles",
    "scopedScreenshot",
  ].includes(feature)
  return `${refusal} ${local}${cloud ? " A configured cloud browser can also do this." : ""}`
}

function embeddedUnsupported(feature: EmbeddedUnsupportedFeature): BrowserSessionError {
  return new BrowserSessionError("browser_feature_unsupported", embeddedUnsupportedMessage(feature))
}

/**
 * Downloads the embedded webview reported this app session
 * (`browser://download`, emitted by `src-tauri/src/browser/downloads.rs`).
 * History across restarts is the Downloads panel's Dexie table; this map only
 * answers `browser_downloads` for the agent.
 */
const embeddedDownloads = new Map<string, BrowserDownloadSummary>()
let embeddedDownloadsInstalled = false

function installEmbeddedDownloadFeed(): void {
  if (embeddedDownloadsInstalled || !isTauri()) return
  embeddedDownloadsInstalled = true
  void onTauriEvent<EmbeddedDownloadEvent>(EMBEDDED_DOWNLOAD_EVENT, (event) => {
    if (!event || typeof event.id !== "string") return
    embeddedDownloads.set(
      event.id,
      embeddedDownloadToSummary(event, embeddedDownloads.get(event.id), Date.now())
    )
  }).catch(() => {
    embeddedDownloadsInstalled = false
  })
}

/** Test seam: forget embedded downloads and the listener registration. */
export function resetEmbeddedDownloads(): void {
  embeddedDownloads.clear()
  embeddedDownloadsInstalled = false
}

/** A storage-area expression for the embedded page (`localStorage` / `sessionStorage`). */
function storageObject(area: BrowserStorageArea): string {
  return area === "session" ? "window.sessionStorage" : "window.localStorage"
}

async function evaluateOrThrow(expression: string): Promise<unknown> {
  const result = await browserClient.embedEvaluate(expression)
  if (!result.ok) throw new Error(result.error ?? "Page evaluation failed")
  return result.value
}

/** Drives the in-app embedded webview via the Tauri `browser_embed_*` commands. */
/** How long a page may take to say which document it is before the browser leaves it. */
const LEAVING_READ_MS = 1_000

interface EmbeddedDocument {
  url: string
  ready: string
  /** Differs for every document, also when the same address loads again. */
  startedAt: number
}

async function readEmbeddedDocument(): Promise<EmbeddedDocument | null> {
  const read = await browserClient.embedEvaluate(
    "({url:String(window.location.href),ready:String(document.readyState),startedAt:performance.timeOrigin})"
  )
  return read.ok && read.value && typeof read.value === "object"
    ? (read.value as EmbeddedDocument)
    : null
}

export class EmbeddedEngine implements BrowserEngine {
  readonly backend = "embedded" as const
  private credentialFilledInSession = false
  /** The last navigation, and the document it is leaving, if that one said which it is. */
  private navigation: { to: string; from: EmbeddedDocument | null; sentAt: number } | null = null
  constructor() {
    installSnapshotInvalidation()
    installEmbeddedDownloadFeed()
  }
  async navigate(url: string) {
    emitAgentActivity(`navigate ${url}`)
    invalidateEmbeddedSnapshot()
    // A page too busy to answer must not keep the browser from leaving it.
    const from = await withTimeout(
      readEmbeddedDocument(),
      LEAVING_READ_MS,
      "embedded document"
    ).catch(() => null)
    const sentAt = Date.now()
    await browserClient.embedNavigate(url)
    this.navigation = { to: url, from, sentAt }
  }
  /** Whether the page is still the one the last navigation leaves; undefined when unknown. */
  private stillLeaving(current: EmbeddedDocument, target?: string): boolean | undefined {
    const { navigation } = this
    if (!navigation || (target !== undefined && target !== navigation.to)) return undefined
    const { from, to, sentAt } = navigation
    // The page never answered. What is older than the navigation is that page.
    if (!from) return current.startedAt < sentAt && !sameUrl(current.url, to)
    if (current.startedAt !== from.startedAt) return false
    // Only the fragment differs: the document stays, and its address changes.
    const withinDocument = to.includes("#") && sameUrl(to, from.url, false)
    return !withinDocument || !sameUrl(current.url, to)
  }
  recordingControl(action: "start" | "resume" | "stop" | "drain"): Promise<unknown> {
    switch (action) {
      case "start":
        return browserClient.embedStartRecord()
      case "resume":
        return browserClient.embedResumeRecord()
      case "stop":
        return browserClient.embedStopRecord()
      case "drain":
        return browserClient.embedDrainRecord()
    }
  }
  resolveRecordedTarget(
    selector: string,
    recorded?: Pick<RecordedTarget, "role" | "name" | "row">
  ): Promise<string> {
    return browserClient.embedRefFor({ ...recorded, selector })
  }
  async snapshot(opts?: SnapshotOptions) {
    // ADR-0127: serve the last walk while nothing invalidated it. Every
    // mutating engine call and every `browser://snapshot` marker marks the
    // cache dirty, so a hit is exactly the tree a fresh walk would produce.
    const cached = embeddedSnapshotCache.get(opts)
    if (cached) return cached
    const { fresh: _fresh, format: _format, diff: _diff, ...walkOpts } = opts ?? {}
    const revision = ++snapshotRevision
    const snapshot = await browserClient.embedSnapshot(walkOpts)
    if (revision === snapshotRevision) embeddedSnapshotCache.set(snapshot, opts)
    return snapshot
  }
  act(reference: string, action: string, args: Record<string, unknown>) {
    emitAgentActivity(`${action} ${reference}`)
    invalidateEmbeddedSnapshot()
    return browserClient.embedAct(reference, action, args)
  }
  async actAt(
    x: number,
    y: number,
    action: BrowserActAtAction,
    args?: BrowserActAtArgs
  ): Promise<BrowserActionResult> {
    emitAgentActivity(`${action} @(${Math.round(x)},${Math.round(y)})`)
    invalidateEmbeddedSnapshot()
    const evaluated = await browserClient.embedEvaluate(
      `window.__cogniaActAt(${JSON.stringify(x)},${JSON.stringify(y)},${JSON.stringify(action)},${JSON.stringify(JSON.stringify(args ?? {}))})`
    )
    if (!evaluated.ok) {
      return {
        ok: false,
        error: evaluated.error ?? "Coordinate action failed",
        generation: evaluated.generation ?? 0,
        ...(evaluated.code ? { code: evaluated.code } : {}),
      }
    }
    const raw =
      typeof evaluated.value === "string"
        ? (JSON.parse(evaluated.value) as Partial<BrowserActionResult>)
        : (evaluated.value as Partial<BrowserActionResult> | null)
    return {
      ok: raw?.ok === true,
      error:
        typeof raw?.error === "string" ? raw.error : raw?.ok ? null : "Coordinate action failed",
      generation: typeof raw?.generation === "number" ? raw.generation : 0,
      ...(typeof raw?.code === "string" ? { code: raw.code } : {}),
    }
  }
  pressKey(key: string, reference = "") {
    emitAgentActivity(`key ${key}`)
    invalidateEmbeddedSnapshot()
    return browserClient.embedAct(reference, "key", { key })
  }
  scroll(args: ScrollArgs) {
    emitAgentActivity(
      args.reference ? `scroll ${args.reference}` : `scroll ${args.direction ?? "down"}`
    )
    // Rectangles and viewport membership change without a DOM mutation.
    invalidateEmbeddedSnapshot()
    const { reference = "", ...rest } = args
    return browserClient.embedAct(reference, "scroll", rest as Record<string, unknown>)
  }
  /** See {@link BrowserEngine.credentialFilled}. */
  get credentialFilled(): boolean {
    return this.credentialFilledInSession
  }
  /** Test seam / app-session reset: forget that a credential was filled. */
  resetCredentialFilled(): void {
    this.credentialFilledInSession = false
  }
  async evaluate(expr: string, options: EvaluateOptions = {}): Promise<EvaluateResult> {
    if (this.credentialFilledInSession && options.credentialFillApproved !== true) {
      return credentialFilledEvaluateRefusal()
    }
    emitAgentActivity("evaluate")
    invalidateEmbeddedSnapshot()
    return browserClient.embedEvaluate(expr)
  }
  readConsole() {
    return browserClient.embedReadConsole()
  }
  readNetwork() {
    return browserClient.embedReadNetwork()
  }
  back() {
    emitAgentActivity("back")
    invalidateEmbeddedSnapshot()
    return browserClient.embedBack()
  }
  forward() {
    emitAgentActivity("forward")
    invalidateEmbeddedSnapshot()
    return browserClient.embedForward()
  }
  reload() {
    emitAgentActivity("reload")
    invalidateEmbeddedSnapshot()
    return browserClient.embedReload()
  }
  stop() {
    emitAgentActivity("stop")
    return browserClient.embedStop()
  }
  async getPage() {
    const [url, title] = await Promise.all([
      browserClient.embedGetUrl(),
      browserClient.embedGetTitle(),
    ])
    return { url, title }
  }
  async listPages(): Promise<BrowserPageSummary[]> {
    const page = await this.getPage()
    return [{ id: "embedded", ...page, active: true }]
  }
  async activatePage(pageId: string): Promise<void> {
    if (pageId !== "embedded") {
      throw new BrowserSessionError("browser_page_not_found", "Browser page not found")
    }
  }
  /**
   * The embedded pane has exactly one page and the pane owns it. Closing it
   * used to navigate to `about:blank`, which wiped whatever the user had open
   * and reported success for a page that still existed (ADR-0201).
   */
  async closePage(pageId: string): Promise<void> {
    await this.activatePage(pageId)
    throw embeddedUnsupported("closePage")
  }
  async createPage(_url?: string): Promise<BrowserPageSummary> {
    throw embeddedUnsupported("createPage")
  }
  async drag(_sourceRef: string, _targetRef: string): Promise<BrowserActionResult> {
    throw embeddedUnsupported("drag")
  }
  async handleDialog(_args: HandleDialogArgs): Promise<BrowserActionResult> {
    throw embeddedUnsupported("handleDialog")
  }
  async setFiles(_reference: string, _paths: string[]): Promise<void> {
    throw embeddedUnsupported("setFiles")
  }
  /** Downloads Rust routed into the downloads directory this app session. */
  async downloads(): Promise<BrowserDownloadSummary[]> {
    installEmbeddedDownloadFeed()
    return [...embeddedDownloads.values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
  }
  waitForText(text: string, opts: WaitForOptions = {}): Promise<WaitForResult> {
    return pollUntil(() => browserClient.embedHasText(text), opts)
  }
  waitForSelector(selector: string, opts: WaitForOptions = {}): Promise<WaitForResult> {
    return pollUntil(() => browserClient.embedHasSelector(selector), opts)
  }
  async waitForNetworkIdle(opts: NetworkIdleOptions = {}): Promise<WaitForResult> {
    const timeoutMs = opts.timeoutMs ?? 10000
    const idleMs = opts.idleMs ?? 500
    const intervalMs = opts.intervalMs ?? 200
    const deadline = Date.now() + timeoutMs
    let lastCompleted: number | null = null
    let stableSince = Date.now()
    for (;;) {
      const st = await browserClient.embedNetworkState()
      const now = Date.now()
      const idle = st.pending === 0 && st.completed === lastCompleted
      if (idle) {
        if (now - stableSince >= idleMs) return { ok: true, timedOut: false }
      } else {
        lastCompleted = st.completed
        stableSince = now
      }
      if (now >= deadline) return { ok: false, timedOut: true }
      await new Promise((resolve) => setTimeout(resolve, intervalMs))
    }
  }
  /**
   * Poll the page until the navigation lands and the document is `complete`.
   * After {@link navigate} that is a document other than the one it left,
   * wherever redirects took it. Otherwise the URL matches `targetUrl` (or has
   * left `fromUrl`), and without either this is a readyState-complete wait,
   * which is the right shape for reload/back/forward and for settling after a
   * click that may or may not navigate. Eval failures mid-swap count as "not
   * ready yet".
   */
  async waitForLoad(opts: WaitForLoadOptions = {}): Promise<WaitForResult> {
    const timeoutMs = opts.timeoutMs ?? 8000
    const intervalMs = opts.intervalMs ?? 150
    if (opts.initialDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, opts.initialDelayMs))
    }
    const deadline = Date.now() + timeoutMs
    for (;;) {
      try {
        const current = await readEmbeddedDocument()
        if (current?.ready === "complete") {
          const cur = current.url
          const leaving = this.stillLeaving(current, opts.targetUrl)
          const arrived =
            leaving !== undefined
              ? !leaving
              : opts.targetUrl
                ? sameUrl(cur, opts.targetUrl, opts.targetUrl.includes("#")) ||
                  (opts.fromUrl != null && !sameUrl(cur, opts.fromUrl, false))
                : opts.fromUrl == null || !sameUrl(cur, opts.fromUrl)
          if (arrived) {
            this.navigation = null
            return { ok: true, timedOut: false }
          }
        }
      } catch {
        // Document mid-swap — the eval bridge can reject; keep polling.
      }
      if (Date.now() >= deadline) return { ok: false, timedOut: true }
      await new Promise((resolve) => setTimeout(resolve, intervalMs))
    }
  }
  async screenshot(options: ScreenshotOptions = {}): Promise<BrowserScreenshot> {
    if ((options.scope ?? "viewport") !== "viewport" || options.ref) {
      throw new BrowserSessionError(
        "browser_feature_unsupported",
        embeddedUnsupportedMessage("scopedScreenshot")
      )
    }
    const rect = getActivePaneRect()
    if (!rect) throw new Error("preview is not open")
    emitAgentActivity("screenshot")
    if (options.annotate !== true) {
      return browserClient.embedCapture(rect)
    }
    const placed = await browserClient
      .embedEvaluate(
        "typeof window.__cogniaSetOfMark === 'function' ? window.__cogniaSetOfMark(true) : { count: 0 }"
      )
      .catch(() => undefined)
    const markCount = Number((placed?.value as { count?: unknown } | null)?.count) || 0
    try {
      const shot = await browserClient.embedCapture(rect)
      return { ...shot, annotated: markCount > 0, markCount }
    } finally {
      await browserClient
        .embedEvaluate(
          "typeof window.__cogniaSetOfMark === 'function' ? window.__cogniaSetOfMark(false) : null"
        )
        .catch(() => undefined)
    }
  }
  async setZoom(zoom: number): Promise<{ ok: boolean; zoom: number }> {
    const normalizedZoom = Number.isFinite(zoom) ? Math.min(5, Math.max(0.25, zoom)) : 1
    await browserClient.embedSetZoom(normalizedZoom)
    return { ok: true, zoom: normalizedZoom }
  }
  find(query: string, options?: FindOptions): Promise<{ matches: number; index: number }> {
    return browserClient.embedFind(query, options)
  }
  findClear(): Promise<void> {
    return browserClient.embedFindClear()
  }
  async pdf(_options?: BrowserPdfOptions): Promise<BrowserPdfResult> {
    throw embeddedUnsupported("pdf")
  }
  async emulate(_options: BrowserEmulateOptions): Promise<BrowserEmulateResult> {
    throw embeddedUnsupported("emulate")
  }
  async listCookies(_domain?: string): Promise<BrowserCookieMeta[]> {
    throw embeddedUnsupported("listCookies")
  }
  /**
   * Clear the embedded webview's cookies for one site (its registrable
   * domain), or every public site when no domain is given. Local development
   * hosts and the app's own origin are left alone by Rust.
   */
  async clearCookies(domain?: string): Promise<BrowserCookieClearResult> {
    emitAgentActivity(domain ? `clear cookies ${domain}` : "clear cookies")
    invalidateEmbeddedSnapshot()
    if (domain) {
      const result = await transport.call<{ removed: number }>("browser_cookie_clear", { domain })
      return { removed: result.removed }
    }
    return transport.call<{ removed: number }>("browser_cookie_clear_all", {})
  }
  async getStorage(area: BrowserStorageArea, key?: string): Promise<BrowserStorageResult> {
    const store = storageObject(area)
    const expression =
      key === undefined
        ? `(()=>{const s=${store};const o={};for(let i=0;i<s.length;i++){const k=s.key(i);if(k!==null)o[k]=s.getItem(k)}return {origin:location.origin,entries:o}})()`
        : `({origin:location.origin,exists:${store}.getItem(${JSON.stringify(key)})!==null,entries:{[${JSON.stringify(key)}]:${store}.getItem(${JSON.stringify(key)})}})`
    const value = (await evaluateOrThrow(expression)) as {
      origin?: string
      exists?: boolean
      entries?: Record<string, string | null>
    } | null
    return {
      area,
      origin: value?.origin,
      entries: value?.entries ?? {},
      ...(key !== undefined && typeof value?.exists === "boolean" ? { exists: value.exists } : {}),
    }
  }
  async setStorage(
    area: BrowserStorageArea,
    key: string,
    value: string
  ): Promise<BrowserMutationResult> {
    emitAgentActivity(`storage set ${key}`)
    invalidateEmbeddedSnapshot()
    await evaluateOrThrow(
      `(${storageObject(area)}.setItem(${JSON.stringify(key)},${JSON.stringify(value)}),true)`
    )
    return { ok: true }
  }
  async clearStorage(area: BrowserStorageArea): Promise<BrowserMutationResult> {
    emitAgentActivity(`storage clear ${area}`)
    invalidateEmbeddedSnapshot()
    await evaluateOrThrow(`(${storageObject(area)}.clear(),true)`)
    return { ok: true }
  }
  async networkRequest(_requestId: string): Promise<BrowserNetworkRequestDetail> {
    throw embeddedUnsupported("networkRequest")
  }
  async detectLoginForms(_pageId?: string): Promise<BrowserLoginForm[]> {
    throw embeddedUnsupported("detectLoginForms")
  }
  async fillCredential(args: BrowserCredentialFillArgs): Promise<BrowserCredentialFillResult> {
    emitAgentActivity("fill credential")
    invalidateEmbeddedSnapshot()
    const url = args.url ?? (await browserClient.embedGetUrl())
    const result = await fillCredential({
      target: "embedded",
      credentialId: args.credentialId ?? null,
      url,
    })
    if (result.filled === true) this.credentialFilledInSession = true
    return {
      filled: result.filled === true,
      username: result.username ?? null,
      reason: result.reason ?? null,
    }
  }
  async listExtensions(): Promise<BrowserExtension[]> {
    throw embeddedUnsupported("extensions")
  }
  async openExtension(
    _extensionId: string,
    _page: "popup" | "options"
  ): Promise<BrowserPageSummary | BrowserActionResult> {
    throw embeddedUnsupported("extensions")
  }
  async finalizeTabs(): Promise<BrowserTabsFinalizeResult> {
    throw embeddedUnsupported("finalizeTabs")
  }
  async cancelDownload(_downloadId: string): Promise<BrowserDownloadSummary> {
    throw embeddedUnsupported("downloadControl")
  }
  async deleteDownload(_downloadId: string): Promise<BrowserDownloadDeleteResult> {
    throw embeddedUnsupported("downloadControl")
  }
  async saveDownload(_downloadId: string, _targetPath: string): Promise<BrowserDownloadSummary> {
    throw embeddedUnsupported("downloadControl")
  }
}

const embedded = new EmbeddedEngine()

export interface EngineRoute {
  engine: BrowserEngine
  backend: BrowserEngineBackend
  tier: TrustTier
  /** Page content must be treated as untrusted (public origin). */
  untrusted: boolean
}

export interface EngineRoutingContext {
  hostProfile?: HostProfile
  backendPreference?: EngineBackendPreference
  remoteEnabled?: boolean
  remoteHealthy?: boolean
  domainAuthorized?: boolean
  /** Override the primed "local Chromium is installed" snapshot. */
  localChromiumInstalled?: boolean
  /**
   * The conversation the call is for (ADR-0214). On local Chromium every
   * conversation drives its own page in the shared session; without one the
   * call is the focused conversation's.
   */
  chatSessionId?: string
  workspaceId?: string
  parentChatSessionId?: string
}

type RemoteBinding = { engine: BrowserEngine; enabled: boolean; healthy: boolean }
const remoteBindings = new Map<string, Map<string, Set<RemoteBinding>>>()

function remoteIdentity(context: EngineRoutingContext) {
  const chat = context.chatSessionId ?? activeChatSessionId() ?? ""
  const parent = context.parentChatSessionId ?? decodeSubSession(chat)?.teamSessionId ?? chat
  const scope = getRuntimeTargetScopeKey()
  return { scope, chat, parent, key: JSON.stringify([scope, parent]) }
}

/** Each pane releases only its own binding, even if another mounted for the same chat. */
export function configureRemoteBrowserEngine(
  engine: BrowserEngine | null,
  readiness = { enabled: false, healthy: false },
  context: EngineRoutingContext = {}
): () => void {
  if (!engine) {
    remoteBindings.clear()
    return () => {}
  }
  const { key } = remoteIdentity(context)
  const workspace = context.workspaceId ?? "default"
  const workspaces = remoteBindings.get(key) ?? new Map<string, Set<RemoteBinding>>()
  const bindings = workspaces.get(workspace) ?? new Set<RemoteBinding>()
  const binding = { engine, ...readiness }
  bindings.add(binding)
  workspaces.set(workspace, bindings)
  remoteBindings.set(key, workspaces)
  return () => {
    bindings.delete(binding)
    if (!bindings.size) workspaces.delete(workspace)
    if (!workspaces.size && remoteBindings.get(key) === workspaces) remoteBindings.delete(key)
  }
}

// A paired device must wait for the person who opened the preview to
// authorize it. Only a pane already mounting for this chat can answer.
const pendingPreviews = new Map<string, Promise<RemoteChromiumEngine | null>>()
export function beginRemoteBrowserPreview(context: EngineRoutingContext) {
  const key = JSON.stringify([remoteIdentity(context).key, context.workspaceId])
  let finish!: (engine: RemoteChromiumEngine | null) => void
  const pending = new Promise<RemoteChromiumEngine | null>((resolve) => {
    finish = resolve
  })
  pendingPreviews.set(key, pending)
  return (engine: RemoteChromiumEngine | null) => {
    if (pendingPreviews.get(key) === pending) pendingPreviews.delete(key)
    finish(engine)
  }
}

function lazyRemoteEngine(identity: ReturnType<typeof remoteIdentity>, workspace?: string) {
  // Resolve the caller's workspace before touching any page. Never mint an
  // interactive device lease on behalf of an unattended agent.
  const ensure = async () => {
    const [
      { getSettings },
      { getSession },
      { listBrowserProfiles, listBrowserDomainGrants },
      { createInteractiveApprovalScope },
    ] = await Promise.all([
      import("@/lib/db/settings"),
      import("@/lib/db/sessions"),
      import("@/lib/db/browser-profiles"),
      import("@/lib/tauri/interactive-approval"),
    ])
    const workspaceId = workspace ?? (await getSession(identity.parent))?.projectId ?? "default"
    const bound = remoteBindings.get(identity.key)?.get(workspaceId)
    const existing = bound && [...bound].at(-1)
    if (existing?.enabled && existing.healthy && existing.engine instanceof RemoteChromiumEngine)
      return existing.engine
    const caller = createInteractiveApprovalScope(REMOTE_BROWSER_APPROVAL_OPERATIONS, {
      scopeKey: identity.scope,
    })
    if (!(await getSettings()).remoteBrowserEnabled)
      throw new BrowserSessionError(
        "browser_feature_unsupported",
        "Enable the remote browser in Settings before using it."
      )
    const status = await caller.call<{ healthy: boolean; reason?: string }>(
      "browser_runtime_status",
      { workspaceId }
    )
    if (!status.healthy)
      throw new BrowserSessionError(
        "browser_feature_unsupported",
        status.reason ?? "browser_runtime_unhealthy"
      )
    const availability = await caller.call<{ capabilities: string[] }>("browser_capability", {
      workspaceId,
      userEnabled: true,
    })
    if (!availability.capabilities.includes("browser"))
      throw new BrowserSessionError("browser_feature_unsupported", "browser_remote_disabled")
    const [profiles, grants] = await Promise.all([
      listBrowserProfiles(workspaceId),
      listBrowserDomainGrants(workspaceId),
    ])
    const profileId = profiles.find((profile) => profile.selected)?.id
    try {
      const { id } = await caller.call<{ id: string }>("browser_session_ensure", {
        workspaceId,
        chatSessionId: identity.chat,
        ...(identity.chat !== identity.parent ? { parentChatSessionId: identity.parent } : {}),
        ...(profileId ? { profileId } : {}),
        domainGrants: grants.map((grant) => grant.domain),
        backendPreference: "remote-chromium",
        userEnabled: true,
      })
      return new RemoteChromiumEngine(id, caller)
    } catch (error) {
      if (
        !error ||
        typeof error !== "object" ||
        !("code" in error) ||
        error.code !== "interactive_approval_required"
      )
        throw error
      const ready = remoteBindings.get(identity.key)?.get(workspaceId)
      const authorized = ready && [...ready].at(-1)
      if (
        authorized?.enabled &&
        authorized.healthy &&
        authorized.engine instanceof RemoteChromiumEngine
      )
        return authorized.engine
      const pending = pendingPreviews.get(JSON.stringify([identity.key, workspaceId]))
      if (!pending) throw error
      let timeout: ReturnType<typeof setTimeout> | undefined
      try {
        const engine = await Promise.race([
          pending,
          new Promise<null>((resolve) => {
            timeout = setTimeout(() => resolve(null), 30000)
          }),
        ])
        if (!engine || identity.scope !== getRuntimeTargetScopeKey()) throw error
        return engine
      } finally {
        clearTimeout(timeout)
      }
    }
  }
  let session: ReturnType<typeof ensure> | undefined
  return new RemoteChromiumEngine(
    () =>
      (session ??= ensure().catch((error) => {
        session = undefined
        throw error
      }))
  )
}

// ── Desktop local runtime (ADR-0201, ADR-0214) ──────────────────────────────

/** A session belongs to its caller even when a pane borrows it. */
interface UserChromeBinding {
  engine: LocalChromiumEngine
  browser: string
}
const paneChrome = new Map<string, UserChromeBinding>()
const agentChrome = new Map<string, UserChromeBinding>()
const attachingChrome = new Map<
  string,
  { browser: string; promise: Promise<LocalChromiumEngine> }
>()
let localChromiumInstalled = false

export const BROWSER_AGENT_LOCAL_SESSION_EVENT = "cognia:browser:agent-local-session"

export interface BrowserAgentLocalSession {
  sessionId: string
  backend: LocalEngineBackend
  chatSessionId?: string
  browser?: string
}

/** An agent may have attached before its pane mounted. */
export function agentUserChromeSession(chatSessionId?: string): BrowserAgentLocalSession | null {
  const binding = agentChrome.get(chatSessionId ?? "")
  return binding
    ? {
        sessionId: binding.engine.sessionId,
        backend: "user-chrome",
        browser: binding.browser,
        chatSessionId,
      }
    : null
}

/** Detach only the pane that owned the binding. Borrowing never transfers ownership. */
export function configureLocalBrowserEngine(
  session: BrowserAgentLocalSession | null,
  chatSessionId?: string,
  detachingId?: string
): void {
  const key = session?.chatSessionId ?? chatSessionId ?? ""
  if (!session) {
    if (!detachingId || paneChrome.get(key)?.engine.sessionId === detachingId)
      paneChrome.delete(key)
    return
  }
  if (session.backend === "local-chromium") {
    localChromiumInstalled = true
    return
  }
  const agent = agentChrome.get(key)
  paneChrome.set(
    key,
    agent?.engine.sessionId === session.sessionId
      ? agent
      : {
          engine: new LocalChromiumEngine(session.sessionId, session.backend),
          browser: session.browser ?? "chrome",
        }
  )
}

function forgetUserChromeSession(sessionId: string) {
  for (const registry of [agentChrome, paneChrome]) {
    for (const [key, binding] of registry)
      if (binding.engine.sessionId === sessionId) registry.delete(key)
  }
}
let chromeListener: Promise<() => void> | undefined
function watchChromeSessions() {
  if (!isTauri() || chromeListener) return
  chromeListener = localBrowser.onEvent((event) => {
    if (event.type === "session.closed" && event.sessionId) forgetUserChromeSession(event.sessionId)
  })
  void chromeListener.catch(() => {
    chromeListener = undefined
  })
}

/** Record whether the managed Chromium is installed (the pane / status poll feed this). */
export function setLocalChromiumInstalled(installed: boolean): void {
  localChromiumInstalled = installed
}

/** The last known install state of the managed Chromium (see `primeLocalBrowserRouting`). */
export function isLocalChromiumInstalled(): boolean {
  return localChromiumInstalled
}

/**
 * Warm the routing snapshots `routeEngine` reads synchronously: the local
 * Chromium install state. Safe to call repeatedly; a failed status read keeps
 * the last known value.
 */
export async function primeLocalBrowserRouting(): Promise<void> {
  if (!isTauri()) return
  try {
    const status = await localBrowser.status()
    setLocalChromiumInstalled(status.installed)
  } catch {
    // No runtime command (older shell / web): keep the last known value.
  }
}

/**
 * Which conversation is on screen, for a caller that names none or names one
 * the dock does not show (an External Bridge client). Wired by
 * `DockPagesLifecycleInitializer`; unwired, such calls get pages of their own
 * that no dock shows.
 */
let activeChatSessionId: () => string | null = () => null
/** External clients pinned to the conversation that was on screen at their first call. */
const foreignOwners = new Map<string, string>()

export function configureAgentPageOwnership(
  options: {
    activeChatSessionId: () => string | null
  } | null
): void {
  activeChatSessionId = options?.activeChatSessionId ?? (() => null)
  foreignOwners.clear()
}

/** External Bridge clients bind their calls to a synthetic conversation id. */
const FOREIGN_CHAT_PREFIX = "external-bridge:"

/**
 * The owner whose pages an agent call drives. A conversation drives its own;
 * an External Bridge client drives pages shown in the conversation that was on
 * screen when it first reached for the browser — its pages then appear as tabs
 * there and follow that task — and keeps that conversation afterwards.
 */
export function agentPageOwner(chatSessionId: string | undefined): string {
  if (chatSessionId && !chatSessionId.startsWith(FOREIGN_CHAT_PREFIX)) {
    return chatPageOwner(chatSessionId)
  }
  const key = chatSessionId ?? "default"
  const pinned = foreignOwners.get(key)
  if (pinned) return pinned
  const active = activeChatSessionId()
  if (!chatSessionId) return active ? chatPageOwner(active) : "agent:default"
  const owner = active ? chatPageOwner(active) : `agent:${chatSessionId}`
  foreignOwners.set(key, owner)
  return owner
}

/** Test seam: forget every local binding. */
export function resetLocalBrowserRouting(): void {
  paneChrome.clear()
  agentChrome.clear()
  attachingChrome.clear()
  void chromeListener?.then(
    (unlisten) => unlisten(),
    () => undefined
  )
  chromeListener = undefined
  localChromiumInstalled = false
  foreignOwners.clear()
  activeChatSessionId = () => null
}

function announceAgentLocalSession(session: BrowserAgentLocalSession): void {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return
  window.dispatchEvent(
    new CustomEvent<BrowserAgentLocalSession>(BROWSER_AGENT_LOCAL_SESSION_EVENT, {
      detail: session,
    })
  )
}

/**
 * The agent's engine on a desktop backend.
 *
 * - `local-chromium`: the conversation's own page in the shared session
 *   (`ownedPageEngine`), the session created on first use.
 * - `user-chrome`: the pane's session when one is bound, else a headless
 *   session of the router's own, announced so a pane can show it.
 */
export async function ensureAgentLocalEngine(
  backend: LocalEngineBackend = "local-chromium",
  options: { headless?: boolean; browser?: string; chatSessionId?: string } = {}
): Promise<BrowserEngine> {
  // Plugins name the browser as a free string; refuse one Rust does not know
  // rather than let it fall back to Chrome silently.
  const browser = backend === "user-chrome" ? options.browser : undefined
  if (browser !== undefined && !isUserChromeBrowser(browser)) {
    throw new BrowserSessionError(
      "browser_feature_unsupported",
      `Unknown browser "${browser}" for user-chrome`
    )
  }
  if (backend === "local-chromium") {
    await ensureSharedLocalBrowser()
    localChromiumInstalled = true
    return ownedPageEngine(agentPageOwner(options.chatSessionId))
  }
  const key = options.chatSessionId ?? ""
  const pane = paneChrome.get(key)
  const agent = agentChrome.get(key)
  if (pane && (!browser || pane.browser === browser)) return pane.engine
  if (agent && (!browser || agent.browser === browser)) return agent.engine
  const requested = browser ?? "chrome"
  const pending = attachingChrome.get(key)
  if (pending) {
    if (browser && pending.browser !== browser)
      throw new BrowserSessionError(
        "browser_feature_unsupported",
        "A different browser is already attaching to this conversation"
      )
    return pending.promise
  }
  watchChromeSessions()
  const sessionId = `agent-${backend}-${Math.random().toString(36).slice(2, 10)}`
  const promise = localBrowser
    .createSession({
      id: sessionId,
      kind: "user-chrome",
      headless: options.headless ?? true,
      ...(browser ? { browser } : {}),
    })
    .then((created) => {
      const engine = new LocalChromiumEngine(created?.id ?? sessionId, backend)
      const binding = { engine, browser: requested }
      agentChrome.set(key, binding)
      // The explicit selection wins immediately, before React mounts the new pane.
      paneChrome.delete(key)
      announceAgentLocalSession({
        sessionId: engine.sessionId,
        backend,
        ...(browser ? { browser } : {}),
        ...(key ? { chatSessionId: key } : {}),
      })
      if (agent && agent.engine.sessionId !== engine.sessionId)
        void localBrowser.closeSession(agent.engine.sessionId).catch(() => undefined)
      return engine
    })
  attachingChrome.set(key, { promise, browser: requested })
  try {
    return await promise
  } finally {
    if (attachingChrome.get(key)?.promise === promise) attachingChrome.delete(key)
  }
}

function userChromeRoute(tier: TrustTier, engine: LocalChromiumEngine): EngineRoute {
  return { engine, backend: "user-chrome", tier, untrusted: tier === "public" }
}

function extensionRoute(tier: TrustTier, chatSessionId: string | undefined): EngineRoute {
  return {
    engine: extensionEngineFor(chatSessionId),
    backend: "extension",
    tier,
    untrusted: tier === "public",
  }
}

function localChromiumRoute(tier: TrustTier, chatSessionId: string | undefined): EngineRoute {
  return {
    engine: ownedPageEngine(agentPageOwner(chatSessionId)),
    backend: "local-chromium",
    tier,
    untrusted: tier === "public",
  }
}

/**
 * Resolve the engine for a TARGET URL (ADR-0201, ADR-0214). Callers pass the
 * URL the next call will act on — for a navigation that is the destination,
 * not the page being left.
 *
 * - Cloud / mobile / headless hosts use the bound remote engine.
 * - An explicit preference is honoured, or refused with the reason.
 * - A pane showing the user's own Chrome keeps the agent on that session.
 * - A public URL the user authorized goes to the cloud browser when it is
 *   ready.
 * - Otherwise local Chromium once installed — localhost included, so dev
 *   servers get DevTools extensions and real tabs — on the conversation's own
 *   page; the embedded webview before that.
 *
 * Active sessions never migrate implicitly between remote and local backends.
 */
export function routeEngine(url: string, context: EngineRoutingContext = {}): EngineRoute {
  const tier = resolveTrustTier(url)
  const untrusted = tier === "public"
  const preference = context.backendPreference ?? "auto"
  const identity = remoteIdentity(context)
  // A preview's availability can guide auto-routing. Its workspace cannot
  // stand in for the caller's project, even when only one pane is mounted.
  const workspaces = remoteBindings.get(identity.key)
  const workspace = context.workspaceId ?? (identity.chat ? undefined : "default")
  const candidates =
    workspace !== undefined
      ? workspaces?.get(workspace)
      : workspaces?.size === 1
        ? [...workspaces.values()][0]
        : undefined
  const binding = candidates && [...candidates].at(-1)
  const remoteEngine = workspace !== undefined ? binding?.engine : undefined
  const remoteReady =
    !!binding &&
    (context.remoteEnabled ?? binding?.enabled) &&
    (context.remoteHealthy ?? binding?.healthy)
  const profile = context.hostProfile ?? detectHostProfile()
  const installed = context.localChromiumInstalled ?? localChromiumInstalled
  const remoteRoute = (): EngineRoute => {
    if (
      !remoteEngine &&
      identity.chat &&
      context.remoteEnabled !== false &&
      context.remoteHealthy !== false
    ) {
      return {
        engine: lazyRemoteEngine(identity, context.workspaceId),
        backend: "remote-chromium",
        tier,
        untrusted,
      }
    }
    if (!remoteReady || !remoteEngine) {
      throw new BrowserSessionError(
        "browser_feature_unsupported",
        "Remote browser is not enabled or healthy"
      )
    }
    return { engine: remoteEngine, backend: "remote-chromium", tier, untrusted }
  }
  const embeddedRoute = (): EngineRoute => ({
    engine: embedded,
    backend: "embedded",
    tier,
    untrusted,
  })

  const chromeKey = context.chatSessionId ?? ""
  const paneLocalEngine = paneChrome.get(chromeKey)?.engine
  const agentLocalEngine = agentChrome.get(chromeKey)?.engine
  switch (preference) {
    case "remote-chromium":
      return remoteRoute()
    case "embedded":
      return embeddedRoute()
    case "local-chromium":
      if (!installed && sharedLocalBrowserStore.getState().status !== "ready") {
        throw new BrowserSessionError(
          "browser_feature_unsupported",
          "Local Chromium is not installed. Install it in Settings → Browser."
        )
      }
      return localChromiumRoute(tier, context.chatSessionId)
    case "user-chrome":
      if (paneLocalEngine || agentLocalEngine)
        return userChromeRoute(tier, (paneLocalEngine ?? agentLocalEngine)!)
      throw new BrowserSessionError(
        "browser_feature_unsupported",
        "No session is attached to your Chrome. Open the browser pane, choose “Your Chrome”, and allow the connection in Chrome."
      )
    case "extension":
      // Refuses, with the remedy, when the conversation is not bound to a
      // paired browser.
      return extensionRoute(tier, context.chatSessionId)
    case "auto":
    default:
      break
  }

  // A conversation the user started from the extension's "let Cognia act in
  // this browser" acts there, whatever the URL: that is what they asked for.
  // Checked before the host profile: a headless Host serves the extension's
  // device socket too, and only a Host ever binds a conversation to a browser.
  //
  // A binding whose browser may not be driven right now still routes there,
  // and the extension route refuses with the reason (B09): quietly acting in
  // the embedded or local browser instead would change what the conversation
  // acts on without anyone choosing it. Picking a backend in the pane is the
  // explicit way out, handled by the preference above.
  if (extensionBindingStateFor(context.chatSessionId)) {
    return extensionRoute(tier, context.chatSessionId)
  }
  if (profile === "cloud-companion" || profile === "mobile-companion" || profile === "headless") {
    return remoteRoute()
  }
  // The user chose their own Chrome in the pane: drive what they see.
  if (paneLocalEngine) return userChromeRoute(tier, paneLocalEngine)
  if (untrusted && context.domainAuthorized === true && remoteReady) return remoteRoute()
  if (agentLocalEngine) return userChromeRoute(tier, agentLocalEngine)
  // `profile` is the desktop here, so the shell half of the check holds.
  return bestLocalDesktopBackend({ tauri: true, localChromiumInstalled: installed }) ===
    "local-chromium"
    ? localChromiumRoute(tier, context.chatSessionId)
    : embeddedRoute()
}
