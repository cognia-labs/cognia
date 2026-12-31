import type {
  BrowserActionResult,
  BrowserSelection,
  BrowserSnapshot,
  BrowserSubmissionDecision,
  BrowserSubmissionDrain,
  BrowserSubmissionGuardMode,
  ConsoleEntry,
  EvaluateResult,
  NetworkEntry,
  SnapshotOptions,
  SubmissionGuardedEngine,
} from "@/lib/browser/protocol"
import type { BrowserExtension } from "@/lib/browser/extensions-client"
import type { RecordedTarget } from "@/lib/browser/recording/protocol"
import {
  BrowserSessionError,
  type BrowserDownloadSummary,
  type BrowserPageSummary,
} from "@/lib/browser/session-types"
import { transport } from "@/lib/tauri/transport-instance"
import type { Transport } from "@/lib/tauri/transport-types"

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
  BrowserLoginForm,
  BrowserMutationResult,
  BrowserNetworkRequestDetail,
  BrowserPdfOptions,
  BrowserPdfResult,
  BrowserScreenshot,
  BrowserStorageArea,
  BrowserStorageResult,
  BrowserTabsFinalizeResult,
  BrowserZoomResult,
  FindOptions,
  HandleDialogArgs,
  NetworkIdleOptions,
  ScreenshotOptions,
  ScrollArgs,
  WaitForLoadOptions,
  WaitForOptions,
  WaitForResult,
} from "./agent-engine"

/**
 * Features the cloud gateway does not route (ADR-0201 added them for the
 * desktop runtime only). Each refusal names the backend that has it.
 */
export const REMOTE_UNSUPPORTED_FEATURES = {
  pdf: "Printing to PDF",
  emulate: "Device and network emulation",
  cookies: "Cookie inspection",
  storage: "Web storage access",
  networkRequest: "Request and response details",
  credentials: "Password autofill",
  extensions: "Chrome extensions",
  finalizeTabs: "Finalizing agent tabs",
  downloadControl: "Cancelling, deleting or copying downloads",
} as const

export type RemoteUnsupportedFeature = keyof typeof REMOTE_UNSUPPORTED_FEATURES

/** Only the interactive operations exposed by this preview, including session lifecycle. */
export const REMOTE_BROWSER_APPROVAL_OPERATIONS = [
  "browser_session_ensure",
  "browser_session_close",
  "browser_navigate",
  "browser_act",
  "browser_act_at",
  "browser_download_save",
  "browser_download_delete",
  "browser_press_key",
  "browser_scroll",
  "browser_evaluate",
  "browser_back",
  "browser_forward",
  "browser_reload",
  "browser_stop",
  "browser_switch_page",
  "browser_close_page",
  "browser_new_page",
  "browser_drag",
  "browser_handle_dialog",
  "browser_set_files",
  "browser_set_zoom",
  "browser_recording_control",
  "browser_recording_ref",
  "browser_submission_configure",
  "browser_submission_resolve",
] as const

function remoteUnsupported(feature: RemoteUnsupportedFeature): BrowserSessionError {
  return new BrowserSessionError(
    "browser_feature_unsupported",
    `${REMOTE_UNSUPPORTED_FEATURES[feature]} is not available on the cloud browser. It is available on the desktop's local Chromium backend.`
  )
}

/** Companion-RPC adapter; Playwright and CDP remain private to WorkspaceRuntime. */
export class RemoteChromiumEngine implements BrowserEngine, SubmissionGuardedEngine {
  readonly backend = "remote-chromium" as const
  constructor(
    private readonly browserSessionId: string | (() => Promise<RemoteChromiumEngine>),
    private readonly caller: Pick<Transport, "call"> = transport
  ) {}

  private call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    if (typeof this.browserSessionId === "function") {
      return this.browserSessionId().then((engine) => engine.call<T>(name, args))
    }
    return this.caller.call<T>(name, { browserSessionId: this.browserSessionId, ...args })
  }

  navigate(url: string): Promise<void | BrowserMutationResult> {
    return this.call("browser_navigate", { url })
  }
  /**
   * ADR-0239: see {@link SubmissionGuardedEngine}. The gateway takes
   * no agent lease for these, so a person holding the page never strands a
   * held submission.
   */
  configureSubmissionGuard(mode: BrowserSubmissionGuardMode): Promise<{ mode: string }> {
    return this.call("browser_submission_configure", { mode })
  }
  /** The page in front's submissions, or `pageId`'s. */
  drainSubmissions(waitMs = 0, pageId?: string): Promise<BrowserSubmissionDrain> {
    return this.call("browser_submission_drain", { waitMs, ...(pageId ? { pageId } : {}) })
  }
  resolveSubmission(
    holdId: string,
    decision: BrowserSubmissionDecision
  ): Promise<{ id: string; decision: string }> {
    return this.call("browser_submission_resolve", { holdId, decision })
  }
  recordingControl(
    action: "start" | "resume" | "stop" | "drain",
    pageId?: string
  ): Promise<unknown> {
    return this.call("browser_recording_control", { action, ...(pageId ? { pageId } : {}) })
  }
  resolveRecordedTarget(
    selector: string,
    recorded?: Pick<RecordedTarget, "role" | "name" | "row">
  ): Promise<string> {
    return this.call("browser_recording_ref", {
      selector,
      ...(recorded ? { role: recorded.role, name: recorded.name, row: recorded.row } : {}),
    })
  }
  snapshot(options?: SnapshotOptions): Promise<BrowserSnapshot> {
    if (!options) return this.call("browser_snapshot", { options })
    const { fresh: _fresh, format: _format, diff: _diff, ...rest } = options
    return this.call("browser_snapshot", { options: rest })
  }
  act(ref: string, action: string, args: Record<string, unknown>): Promise<BrowserActionResult> {
    return this.call("browser_act", { ref, action, args })
  }
  actAt(
    x: number,
    y: number,
    action: BrowserActAtAction,
    args?: BrowserActAtArgs
  ): Promise<BrowserActionResult> {
    return this.call("browser_act_at", { x, y, action, ...args })
  }
  pressKey(key: string, ref?: string): Promise<BrowserActionResult> {
    return this.call("browser_press_key", { key, ref })
  }
  scroll(args: ScrollArgs): Promise<BrowserActionResult> {
    return this.call("browser_scroll", args as Record<string, unknown>)
  }
  evaluate(expression: string): Promise<EvaluateResult> {
    return this.call("browser_evaluate", { expression })
  }
  readConsole(readerId?: string): Promise<ConsoleEntry[]> {
    return this.call("browser_read_console", readerId ? { readerId } : {})
  }
  readNetwork(readerId?: string): Promise<NetworkEntry[]> {
    return this.call("browser_read_network", readerId ? { readerId } : {})
  }
  back(): Promise<void | BrowserMutationResult> {
    return this.call("browser_back")
  }
  forward(): Promise<void | BrowserMutationResult> {
    return this.call("browser_forward")
  }
  reload(): Promise<void | BrowserMutationResult> {
    return this.call("browser_reload")
  }
  stop(): Promise<void | BrowserMutationResult> {
    return this.call("browser_stop")
  }
  getPage(): Promise<{ url: string; title: string }> {
    return this.call("browser_get_page")
  }
  listPages(): Promise<BrowserPageSummary[]> {
    return this.call("browser_pages")
  }
  activatePage(pageId: string): Promise<void> {
    return this.call("browser_switch_page", { pageId })
  }
  closePage(pageId: string): Promise<void> {
    return this.call("browser_close_page", { pageId })
  }
  createPage(url?: string): Promise<BrowserPageSummary | BrowserActionResult> {
    return this.call("browser_new_page", { url })
  }
  drag(sourceRef: string, targetRef: string): Promise<BrowserActionResult> {
    return this.call("browser_drag", { sourceRef, targetRef })
  }
  handleDialog(args: HandleDialogArgs): Promise<BrowserActionResult> {
    return this.call("browser_handle_dialog", {
      accept: args.accept,
      ...(args.promptText !== undefined ? { promptText: args.promptText } : {}),
    })
  }
  setFiles(ref: string, paths: string[]): Promise<void | BrowserMutationResult> {
    return this.call("browser_set_files", { ref, paths })
  }
  downloads(): Promise<BrowserDownloadSummary[]> {
    return this.call("browser_downloads")
  }
  waitForText(text: string, options?: WaitForOptions): Promise<WaitForResult> {
    return this.call("browser_wait_for", { text, options })
  }
  waitForSelector(selector: string, options?: WaitForOptions): Promise<WaitForResult> {
    return this.call("browser_wait_for", { selector, options })
  }
  waitForNetworkIdle(options?: NetworkIdleOptions): Promise<WaitForResult> {
    return this.call("browser_wait_for", { networkIdle: true, options })
  }
  waitForLoad(options?: WaitForLoadOptions): Promise<WaitForResult> {
    return this.call("browser_wait_for_load", { options })
  }
  screenshot(options?: ScreenshotOptions): Promise<BrowserScreenshot> {
    return this.call("browser_screenshot", options ? { options } : {})
  }
  setZoom(zoom: number): Promise<BrowserZoomResult> {
    return this.call("browser_set_zoom", { zoom })
  }
  find(query: string, options?: FindOptions): Promise<{ matches: number; index: number }> {
    return this.call("browser_find", { query, options })
  }
  findClear(): Promise<void> {
    return this.call("browser_find_clear")
  }
  selectionForRef(
    ref: string
  ): Promise<{ ok: boolean; error?: string | null; selection: BrowserSelection | null }> {
    return this.call("browser_selection_for_ref", { ref })
  }
  async pdf(_options?: BrowserPdfOptions): Promise<BrowserPdfResult> {
    throw remoteUnsupported("pdf")
  }
  async emulate(_options: BrowserEmulateOptions): Promise<BrowserEmulateResult> {
    throw remoteUnsupported("emulate")
  }
  async listCookies(_domain?: string): Promise<BrowserCookieMeta[]> {
    throw remoteUnsupported("cookies")
  }
  async clearCookies(_domain?: string): Promise<BrowserCookieClearResult> {
    throw remoteUnsupported("cookies")
  }
  async getStorage(_area: BrowserStorageArea, _key?: string): Promise<BrowserStorageResult> {
    throw remoteUnsupported("storage")
  }
  async setStorage(
    _area: BrowserStorageArea,
    _key: string,
    _value: string
  ): Promise<BrowserMutationResult> {
    throw remoteUnsupported("storage")
  }
  async clearStorage(_area: BrowserStorageArea): Promise<BrowserMutationResult> {
    throw remoteUnsupported("storage")
  }
  async networkRequest(_requestId: string): Promise<BrowserNetworkRequestDetail> {
    throw remoteUnsupported("networkRequest")
  }
  async detectLoginForms(_pageId?: string): Promise<BrowserLoginForm[]> {
    throw remoteUnsupported("credentials")
  }
  async fillCredential(_args: BrowserCredentialFillArgs): Promise<BrowserCredentialFillResult> {
    throw remoteUnsupported("credentials")
  }
  async listExtensions(): Promise<BrowserExtension[]> {
    throw remoteUnsupported("extensions")
  }
  async openExtension(
    _extensionId: string,
    _page: "popup" | "options"
  ): Promise<BrowserPageSummary | BrowserActionResult> {
    throw remoteUnsupported("extensions")
  }
  async finalizeTabs(): Promise<BrowserTabsFinalizeResult> {
    throw remoteUnsupported("finalizeTabs")
  }
  async cancelDownload(_downloadId: string): Promise<BrowserDownloadSummary> {
    throw remoteUnsupported("downloadControl")
  }
  async deleteDownload(_downloadId: string): Promise<BrowserDownloadDeleteResult> {
    throw remoteUnsupported("downloadControl")
  }
  async saveDownload(_downloadId: string, _targetPath: string): Promise<BrowserDownloadSummary> {
    throw remoteUnsupported("downloadControl")
  }
}
