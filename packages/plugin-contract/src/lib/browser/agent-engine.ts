/**
 * The plugin contract's share of `lib/browser/agent-engine.ts`, which re-exports these.
 */
import type {
  BrowserActionResult,
  BrowserDialogState,
  BrowserSnapshot,
  ConsoleEntry,
  EvaluateResult,
  NetworkEntry,
  SnapshotOptions,
} from "./protocol"
import type { BrowserDownloadSummary, BrowserPageSummary } from "./session-types"
import type { BrowserExtension } from "./extensions-client"
import type { CredentialFillReason } from "./passwords"
import type { RecordedTarget } from "./recording/protocol"
import type { Screenshot } from "../automation/types"

export interface BrowserEngine {
  navigate(url: string): Promise<void | BrowserMutationResult>
  /**
   * Host UI recording only: fixed helpers, never arbitrary page evaluation.
   * `pageId` names the page being recorded; without it the active page is meant.
   */
  recordingControl?(
    action: "start" | "resume" | "stop" | "drain",
    pageId?: string
  ): Promise<unknown>
  /**
   * Resolve one top-document recorded selector in this engine's ref namespace.
   * `recorded` is what the element was called when it was recorded, and the
   * text of its row; another element at the same place does not match.
   */
  resolveRecordedTarget?(
    selector: string,
    recorded?: Pick<RecordedTarget, "role" | "name" | "row">
  ): Promise<string>
  snapshot(opts?: SnapshotOptions): Promise<BrowserSnapshot>
  act(
    reference: string,
    action: string,
    args: Record<string, unknown>
  ): Promise<BrowserActionResult>
  /**
   * Coordinate-based fallback action (`click`, `double_click`, `hover`) for
   * canvas/WebGL/SVG targets without a DOM accessibility ref.
   */
  actAt?(
    x: number,
    y: number,
    action: BrowserActAtAction,
    args?: BrowserActAtArgs
  ): Promise<BrowserActionResult>
  /** Press a key chord (Enter, Tab, ctrl+a, …); ref optional (focused element). */
  pressKey(key: string, reference?: string): Promise<BrowserActionResult>
  /** Scroll an element into view (ref) or the page (direction/amount). */
  scroll(args: ScrollArgs): Promise<BrowserActionResult>
  /**
   * Evaluate a JS expression in the page (trust-gated by the caller). Once
   * {@link BrowserEngine.credentialFilled} is set the engine refuses with
   * `browser_human_input_required` unless the caller passes
   * `credentialFillApproved` for a person's per-call approval of THIS
   * expression (ADR-0201).
   */
  evaluate(expr: string, options?: EvaluateOptions): Promise<EvaluateResult>
  readConsole(): Promise<ConsoleEntry[]>
  readNetwork(): Promise<NetworkEntry[]>
  back(): Promise<void | BrowserMutationResult>
  forward(): Promise<void | BrowserMutationResult>
  reload(): Promise<void | BrowserMutationResult>
  stop(): Promise<void | BrowserMutationResult>
  getPage(): Promise<{ url: string; title: string }>
  listPages(): Promise<BrowserPageSummary[]>
  activatePage(pageId: string): Promise<void>
  closePage(pageId: string): Promise<void>
  createPage(url?: string): Promise<BrowserPageSummary | BrowserActionResult>
  drag(sourceRef: string, targetRef: string): Promise<BrowserActionResult>
  handleDialog(args: HandleDialogArgs): Promise<BrowserActionResult>
  setFiles(reference: string, paths: string[]): Promise<void | BrowserMutationResult>
  downloads(): Promise<BrowserDownloadSummary[]>
  waitForText(text: string, opts?: WaitForOptions): Promise<WaitForResult>
  waitForSelector(selector: string, opts?: WaitForOptions): Promise<WaitForResult>
  waitForNetworkIdle(opts?: NetworkIdleOptions): Promise<WaitForResult>
  /** Wait for a just-triggered navigation to land (document loaded). */
  waitForLoad(opts?: WaitForLoadOptions): Promise<WaitForResult>
  screenshot(options?: ScreenshotOptions): Promise<BrowserScreenshot>
  setZoom(zoom: number): Promise<BrowserZoomResult>
  find(query: string, options?: FindOptions): Promise<{ matches: number; index: number }>
  findClear(): Promise<void>

  // ── ADR-0201 ─────────────────────────────────────────────────────────────
  /** Which backend this engine drives. */
  readonly backend: BrowserEngineBackend
  /** Print the active page to a PDF in the downloads directory. */
  pdf(options?: BrowserPdfOptions): Promise<BrowserPdfResult>
  /** Device / viewport / locale / network emulation for the session. */
  emulate(options: BrowserEmulateOptions): Promise<BrowserEmulateResult>
  /** Cookie METADATA (never values), optionally for one domain. */
  listCookies(domain?: string): Promise<BrowserCookieMeta[]>
  clearCookies(domain?: string): Promise<BrowserCookieClearResult>
  getStorage(area: BrowserStorageArea, key?: string): Promise<BrowserStorageResult>
  setStorage(area: BrowserStorageArea, key: string, value: string): Promise<BrowserMutationResult>
  clearStorage(area: BrowserStorageArea): Promise<BrowserMutationResult>
  /** One request's headers and truncated body; auth headers redacted by the runtime. */
  networkRequest(requestId: string): Promise<BrowserNetworkRequestDetail>
  detectLoginForms(pageId?: string): Promise<BrowserLoginForm[]>
  /**
   * Rust fills the password; only `{filled, username}` comes back. A
   * successful fill sets {@link BrowserEngine.credentialFilled}.
   */
  fillCredential(args: BrowserCredentialFillArgs): Promise<BrowserCredentialFillResult>
  /**
   * True once a vault credential was filled in this engine's session: the page
   * may hold a password, so `evaluate` needs per-call approval. Absent on
   * engines that cannot fill credentials (the cloud engine).
   */
  readonly credentialFilled?: boolean
  listExtensions(): Promise<BrowserExtension[]>
  openExtension(
    extensionId: string,
    page: "popup" | "options"
  ): Promise<BrowserPageSummary | BrowserActionResult>
  /** Close the tabs this session opened, leave the user's alone. */
  finalizeTabs(): Promise<BrowserTabsFinalizeResult>
  cancelDownload(downloadId: string): Promise<BrowserDownloadSummary>
  deleteDownload(downloadId: string): Promise<BrowserDownloadDeleteResult>
  /**
   * Copy a finished download. Local Chromium / user Chrome ignore
   * `targetPath`: the user picks the destination in a native save dialog.
   */
  saveDownload(downloadId: string, targetPath?: string): Promise<BrowserDownloadSummary>
  /**
   * The request rules this conversation set in its own tabs: they answer,
   * fail, delay or redirect requests, or rewrite their headers. Only the
   * extension backend, and only an extension whose `hello` named
   * `network-rules-v1`; the rules end with the conversation's tabs.
   */
  networkRules?(args: BrowserNetworkRulesArgs): Promise<BrowserNetworkRulesResult>
  /**
   * What the person recorded in the browser, to turn into a test, and
   * recording in this conversation's own tabs (`recording-v1`, extension only).
   */
  recordings?(args: BrowserRecordingsArgs): Promise<BrowserRecordingsResult>
}

/** How a rule picks requests and what it does to them (ADR-0242). */
export interface BrowserNetworkRule {
  /** `*` wildcards, `/regex/flags`, or else a case-insensitive part of the absolute URL. */
  match: string
  /** One method, or any when absent. */
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS"
  action:
    "fail" | "respond" | "modify" | "delay" | "redirect" | "request_headers" | "response_headers"
  /** `respond`: the status (200–599). `modify`: a status to replace the real one. */
  status?: number
  /** `respond`: the body. `modify`: JSON merged into the real body, or text replacing it. */
  body?: string
  /** `respond`/`modify`: response headers. `*_headers`: headers to set. */
  headers?: Record<string, string>
  /** `*_headers`: header names to remove. */
  removeHeaders?: string[]
  /** `delay`, or before any other action: milliseconds (≤ 30 000). */
  delayMs?: number
  /** `redirect`: the absolute URL requests go to instead. */
  redirectTo?: string
  /** Stop after this many matches; absent or 0 means every match. */
  times?: number
}

/** A rule as the browser holds it. */
export interface BrowserNetworkRuleState extends BrowserNetworkRule {
  id: string
  /**
   * Matches the page counted. `null` for an `all-requests` rule: the browser
   * applies it and, without reading the person's history, cannot count it.
   */
  hits: number | null
  /**
   * What the browser can apply it to: every request of the tab (headers,
   * blocking and redirects), or only the page's own `fetch`/XHR (made-up and
   * modified bodies).
   */
  coverage: "all-requests" | "page-requests"
  /**
   * Whether it is in effect now, or what it waits for:
   * - `applied`: the browser holds it, or the open pages took it.
   * - `waiting_for_page`: the conversation has no page yet.
   * - `permission_required`: the person has not granted what it needs.
   * - `unsupported`: the browser cannot run its expression.
   * - `next_load`: the page open now did not take it; its next load will.
   * - `not_applied`: the browser refused the last change.
   *
   * Absent from an extension that does not say, which is not "applied".
   */
  state?:
    | "applied"
    | "waiting_for_page"
    | "permission_required"
    | "unsupported"
    | "next_load"
    | "not_applied"
}

export type BrowserNetworkRulesArgs =
  { action: "set"; rules: BrowserNetworkRule[] } | { action: "clear" } | { action: "list" }

export interface BrowserNetworkRulesResult {
  rules: BrowserNetworkRuleState[]
  /** `set`: how many of them are saved but not in effect. */
  notice?: string
  /** `clear`: page ids still under the old rules until they are loaded again. */
  reloadToFinish?: string[]
}

export interface BrowserRecordingSummary {
  id: string
  title: string
  url: string
  startedAt: number
  stoppedAt?: number
  stepCount: number
  /** Recorded in an agent's tab rather than by the person. */
  byAgent: boolean
  /** Something is missing from the steps, or one has no locator of its own. */
  incomplete?: boolean
}

/** One recorded step, in the agent's own action vocabulary. */
export interface BrowserRecordedStep {
  action:
    | "navigate"
    | "click"
    | "double_click"
    | "hover"
    | "fill"
    | "select"
    /** Files were chosen; `values` has their names, as a page never learns where they are. */
    | "set_files"
    | "press_key"
    | "scroll"
    | "assert"
    /** Steps are missing here; `reason` says why. */
    | "gap"
  /**
   * Locators best first: test id, role and name, label, placeholder, text,
   * row, CSS. Each found this element and no other; when none did, the list is
   * empty and `ambiguous` has ones that find others too.
   */
  target?: { locators: string[]; ambiguous?: string[]; role?: string; name?: string }
  /** Typed text, a chosen option, a key chord, `checked`/`unchecked`. Never set for a secret field. */
  value?: string
  /** Every option chosen in a list that takes several, or file by name; none included. */
  values?: string[]
  /** The whole length of a value, address, text or list of which only the beginning is here. */
  truncated?: number
  /**
   * `gap`: the recorder could not be put in the page (`page`), got in after
   * the page had been used (`late`), could not be saved (`storage`), or the
   * recording was full (`limit`).
   */
  reason?: "page" | "late" | "storage" | "limit"
  /** A secret field: the value was not recorded; a test reads it from its environment. */
  secret?: boolean
  url?: string
  /**
   * `assert`: what is checked. `checked` expects `checked`, `unchecked` or
   * `mixed`; `values` expects the step's `values`.
   */
  assertion?: {
    kind: "visible" | "text" | "value" | "values" | "checked" | "count" | "url"
    expected?: string | number
  }
  at: number
}

export type BrowserRecordingsArgs =
  | { action: "start" }
  | { action: "stop" }
  | { action: "list" }
  | { action: "get"; id: string; format?: "steps" | "playwright" }

export type BrowserRecordingsResult =
  | { recording: BrowserRecordingSummary }
  | { recordings: BrowserRecordingSummary[] }
  | {
      recording: BrowserRecordingSummary & { steps: BrowserRecordedStep[] }
      /** `format: "playwright"`: a Playwright test the browser generated from the steps. */
      playwright?: string
    }

/** Options for {@link BrowserEngine.evaluate}. */
export interface EvaluateOptions {
  /**
   * A person approved this exact expression for this one call, after a vault
   * credential was filled. Only the first-party browser tools set it, and only
   * after their own confirmation dialog; the plugin engine facade drops it.
   */
  credentialFillApproved?: boolean
}

/** The engine-level backend names (the router's `EngineRoute.backend`). */
export type BrowserEngineBackend =
  | "embedded"
  | "local-chromium"
  | "user-chrome"
  | "remote-chromium"
  /** The user's own browser through the Browser Companion extension (ADR-0228 §6). */
  | "extension"

export interface BrowserPdfOptions {
  /** Page to print; defaults to the active page. */
  pageId?: string
  landscape?: boolean
  /** Default true. */
  printBackground?: boolean
  preferCSSPageSize?: boolean
  /** 0.1–2. */
  scale?: number
  /** Inches, ≤ 100. */
  paperWidth?: number
  paperHeight?: number
  /** Inches, ≤ 20. */
  marginTop?: number
  marginBottom?: number
  marginLeft?: number
  marginRight?: number
  /** e.g. `"1-3, 5"`. */
  pageRanges?: string
  /** File name in the downloads directory (`.pdf` appended when missing). */
  filename?: string
}

export interface BrowserPdfResult {
  /** Absolute path in the downloads directory (desktop runtime). */
  path?: string
  download?: BrowserDownloadSummary
}

export interface BrowserEmulateOptions {
  pageId?: string
  /** Drop every override on the page. */
  reset?: boolean
  /** A Playwright device descriptor name (`iPhone 15`, `Pixel 7`, …). */
  device?: string
  viewport?: { width: number; height: number; deviceScaleFactor?: number }
  userAgent?: string
  colorScheme?: "light" | "dark" | "no-preference"
  locale?: string
  timezone?: string
  /** `null` clears a previous override. */
  geolocation?: { latitude: number; longitude: number; accuracy?: number } | null
  offline?: boolean
}

export interface BrowserEmulateResult extends BrowserMutationResult {
  /** Which overrides took effect (`viewport`, `userAgent`, `offline`, `reset`, …). */
  applied?: string[]
}

export interface BrowserCookieMeta {
  name: string
  domain: string
  path: string
  /** Epoch seconds; null for a session cookie. */
  expires: number | null
  secure: boolean
  httpOnly: boolean
  sameSite?: string
  /** Value length in bytes — the value itself never leaves the runtime. */
  size?: number
}

/** What became of the cookies that were asked to go. */
export interface BrowserCookieClearResult {
  /** Confirmed removed. */
  removed: number
  /** The domain it was limited to, when the engine says. */
  domain?: string | null
  /** Listed, but no longer there when it came to removing them. */
  alreadyGone?: number
  /** Still there: the browser did not remove them. */
  kept?: number
}

export interface BrowserTabsFinalizeResult {
  /** Tabs that are gone. */
  closed: number
  /** Page ids of tabs that would not close, still the session's own. */
  stillOpen?: string[]
}

export interface BrowserDownloadDeleteResult {
  /** The file, or the part of it that had arrived, was removed from disk. */
  deleted: boolean
  id: string
  /** There was no file any more; only the entry was left. */
  alreadyGone?: boolean
  /** The browser would not drop its entry. */
  stillListed?: boolean
}

export type BrowserStorageArea = "local" | "session"

export interface BrowserStorageResult {
  area: BrowserStorageArea
  origin?: string
  /**
   * All entries (no `key`) or the one asked for. A `null` value is a real
   * "absent" only when `valuesWithheld` is not set; see `exists` for a
   * single-key read.
   */
  entries: Record<string, string | null>
  /**
   * The runtime withheld the values (a non-loopback origin on local
   * Chromium): every value is `null` and says nothing about the real one.
   */
  valuesWithheld?: boolean
  /** Single-key read: whether the key exists, reported even when its value is withheld. */
  exists?: boolean
}

export interface BrowserNetworkRequestDetail {
  id?: string
  url: string
  method: string
  status: number | null
  requestHeaders: Record<string, string>
  responseHeaders: Record<string, string>
  /** UTF-8 text, or base64 when `bodyEncoding` says so; null when withheld. */
  body: string | null
  bodyEncoding?: "utf8" | "base64" | null
  truncated: boolean
  bodyBytes?: number
  /** True after human keyboard input or a credential fill: bodies are withheld. */
  bodyRedacted?: boolean
}

export interface BrowserLoginForm {
  ref: string
  usernameRef?: string
  passwordRef: string
  origin: string
}

export interface BrowserCredentialFillArgs {
  /** A vault credential id; omitted → the unique registrable-domain match. */
  credentialId?: string
  pageId?: string
  /** The page URL to match against; defaults to the live page. */
  url?: string
}

export interface BrowserCredentialFillResult {
  filled: boolean
  username: string | null
  reason: CredentialFillReason | null
}

export interface BrowserMutationResult extends BrowserDialogState {
  ok: boolean
  error?: string | null
  generation?: number
}

export interface BrowserZoomResult extends BrowserMutationResult {
  zoom?: number
}

export interface HandleDialogArgs {
  accept: boolean
  promptText?: string
}

export interface FindOptions {
  forward?: boolean
  matchCase?: boolean
}

export type BrowserActAtAction = "click" | "double_click" | "hover"

export interface BrowserActAtArgs {
  modifiers?: string[]
  button?: "left" | "middle" | "right"
}

export interface ScreenshotOptions {
  scope?: "viewport" | "fullPage" | "element"
  ref?: string
  /** Overlay Set-of-Mark ref badges on interactive elements before capture. */
  annotate?: boolean
}

/** A picture, and how much of what was asked for is in it. */
export interface BrowserScreenshot extends Screenshot {
  /** With `annotate`: whether any badge is in the picture. */
  annotated?: boolean
  markCount?: number
  /** The snapshot generation the badges' refs belong to. */
  generation?: number
  /** It does not show all of the page or element asked for. */
  truncated?: boolean
}

export interface ScrollArgs {
  reference?: string
  direction?: "up" | "down" | "left" | "right" | "top" | "bottom"
  amount?: number
}

export interface WaitForOptions {
  /** Wait for the condition to be met (default) or to clear. */
  mode?: "appear" | "disappear"
  timeoutMs?: number
  intervalMs?: number
}

export interface NetworkIdleOptions {
  timeoutMs?: number
  /** How long the network must stay quiet (no in-flight + no completions). */
  idleMs?: number
  intervalMs?: number
}

export interface WaitForResult {
  ok: boolean
  timedOut: boolean
}

export interface WaitForLoadOptions {
  /** URL the navigation should land on (redirects may change it — see fromUrl). */
  targetUrl?: string
  /** URL before the navigation; leaving it also counts as "arrived". */
  fromUrl?: string
  timeoutMs?: number
  intervalMs?: number
  /** Delay before the first poll (lets a same-URL reload actually start). */
  initialDelayMs?: number
}

export type EngineBackendPreference =
  "auto" | "embedded" | "remote-chromium" | "local-chromium" | "user-chrome" | "extension"
