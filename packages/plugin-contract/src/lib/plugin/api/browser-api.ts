/**
 * The plugin contract's share of `lib/plugin/api/browser-api.ts`, which re-exports these.
 */
import type { BrowserAnnotationRow } from "../../db/browser-annotations"
import type { BrowserBackend } from "../../browser/backend-availability"
import type { BrowserDownloadSummary } from "../../browser/session-types"
import type {
  BrowserEngine,
  BrowserEngineBackend,
  EngineBackendPreference,
} from "../../browser/agent-engine"

import type { TrustTier } from "../../browser/protocol"

export type PrivilegedBrowserEngineMethod = (typeof PRIVILEGED_BROWSER_ENGINE_METHODS)[number]

/**
 * The engine a plugin receives. Every other plugin gets a facade WITHOUT the
 * privileged methods (absent at runtime, optional here), and whose `evaluate`
 * never forwards the post-fill approval flag. The first-party plugin receives
 * the engine itself.
 */
export type PluginBrowserEngine = Omit<BrowserEngine, PrivilegedBrowserEngineMethod> &
  Partial<Pick<BrowserEngine, PrivilegedBrowserEngineMethod>>

export interface PluginBrowserRoute {
  /** The full engine for the first-party Browser Tools; a facade for every other plugin. */
  engine: PluginBrowserEngine
  tier: TrustTier
  untrusted: boolean
  /** Which engine the router picked (ADR-0201). */
  backend?: BrowserEngineBackend
}

export interface PluginBrowserRoutingContext {
  domainAuthorized?: boolean
  /** A per-chat backend choice made with `browser_open` (ADR-0201). */
  backendPreference?: EngineBackendPreference
  /**
   * The conversation the call is for: on local Chromium each conversation
   * drives its own page (ADR-0214).
   */
  chatSessionId?: string
  /**
   * The handler Bot run the engine acts for (`ctx.runId`). While that run
   * lasts, what its actions submit may reach the sites its installation
   * lists (ADR-0239); without it, a plugin's submission borrows no list.
   */
  botRunId?: string
}

/** A tab of the side browser that the plugin opened. Plain data: the id is the handle. */
export interface PluginBrowserTab {
  id: string
  /** The conversation it belongs to. */
  chatSessionId: string
  /** The address it was opened with. */
  url: string
  /** It is the tab that the browser of its conversation shows. */
  active: boolean
}

export interface PluginBrowserAPI {
  routeEngine(url: string, context?: PluginBrowserRoutingContext): PluginBrowserRoute
  isDomainAuthorized(url: string): boolean
  primeDomainGrants(): Promise<string[]>
  saveAnnotation(annotation: BrowserAnnotationRow): Promise<void>
  /** Warm the "local Chromium installed" snapshot `routeEngine` reads. */
  primeLocalRouting(): Promise<void>
  /** Create (once) or reuse the agent's local runtime session for a backend. */
  ensureLocalEngine(
    backend: "local-chromium" | "user-chrome",
    options?: {
      headless?: boolean
      browser?: string
      chatSessionId?: string
      /** As {@link PluginBrowserRoutingContext.botRunId}. */
      botRunId?: string
    }
  ): Promise<PluginBrowserEngine>
  /**
   * Ask the browser pane to show `url` (empty: whatever it has open) on
   * `backend`, for `chatSessionId`'s page. True when a pane or a host
   * revealing one took the request.
   */
  openPane(url: string, options?: { backend?: BrowserBackend; chatSessionId?: string }): boolean
  /**
   * Open an http or https address in a tab of its own, which stays the
   * plugin's: unlike `openPane`, which may reuse a tab of the conversation. In a
   * conversation that is not on screen the tab waits there. Null when there is
   * no such conversation, or when the plugin may not open the address now.
   *
   * The tab is the plugin's while it shows the site it was opened with. When the
   * user goes to another site in it, the methods below no longer find it.
   */
  openTab(
    url: string,
    options?: { backend?: BrowserBackend; chatSessionId?: string }
  ): Promise<PluginBrowserTab | null>
  /** The plugin's tabs in all conversations, also those from before a restart. */
  listTabs(): Promise<PluginBrowserTab[]>
  /** Bring a tab to the front of its conversation. False when it is not the plugin's. */
  showTab(tabId: string): Promise<boolean>
  /** Close a tab and its page. False when it is not the plugin's. */
  closeTab(tabId: string): Promise<boolean>
  /** Called for each tab of the plugin that is gone, whoever closed it. Returns the unsubscribe. */
  onTabClosed(listener: (tab: PluginBrowserTab) => void): () => void
  /** Hand a finished download to the composer of `chatSessionId`. */
  attachDownload(download: BrowserDownloadSummary, chatSessionId: string): boolean
  /** Whether a person can currently see the app window. */
  isSurfaceVisible(): boolean
}

/**
 * Engine methods only the first-party Browser Tools plugin receives. They put a
 * vault password into a page, or return a site's session state (storage
 * values, request bodies, cookie metadata) or wipe it (cookies) — the plugin
 * gates each behind an approval / trust check; any other plugin would not.
 */
export const PRIVILEGED_BROWSER_ENGINE_METHODS = [
  "recordingControl",
  "resolveRecordedTarget",
  "fillCredential",
  "getStorage",
  "networkRequest",
  "listCookies",
  "clearCookies",
  "networkRules",
  "recordings",
] as const
