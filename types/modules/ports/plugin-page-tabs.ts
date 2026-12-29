// The `plugin-page-tabs` capability port: tabs of the browser beside the
// conversation that belong to a plugin. The `artifact` module provides it, for
// it owns the dock that shows them; `ctx.browser` and `ctx.persistentProcesses`
// ask through it. With no provider, or without a window, nothing is opened.
//
// A plugin's tab is always a new one, and it stays the plugin's for as long as
// it shows the site it was opened with. Once the user goes to another site in
// it, the page is the user's: the plugin no longer sees the tab and cannot
// close it, until it is back on that site.

import type { BrowserBackend } from "@cognia/plugin-contract/lib/browser/backend-availability"
import type { PluginBrowserTab } from "@cognia/plugin-contract/lib/plugin/api/browser-api"

export interface PluginTabRequest {
  backend?: BrowserBackend
  /** The conversation it belongs to. Default: the one on screen. */
  chatSessionId?: string
  /**
   * What the plugin shows in it, to find the tab of one of its own things. A
   * tab of the conversation that already shows it at this address comes to the
   * front instead of a second one.
   */
  subject?: string
}

export interface PluginPageTabsPort {
  /**
   * Open `url` in a tab of its own. Null where there is no conversation to show
   * it in. The caller has checked whether the plugin may open the address.
   */
  open(pluginId: string, url: string, request?: PluginTabRequest): Promise<PluginBrowserTab | null>
  list(pluginId: string): Promise<PluginBrowserTab[]>
  /** The tabs that show `subject`, the one on screen first. One for each conversation. */
  find(pluginId: string, subject: string): Promise<PluginBrowserTab[]>
  /** Bring a tab to the front of its conversation. False when it is not the plugin's (any more). */
  show(pluginId: string, tabId: string): Promise<boolean>
  /** Close a tab and its page. False when it is not the plugin's (any more). */
  close(pluginId: string, tabId: string): Promise<boolean>
  /** Told about each of the plugin's tabs that is gone, whoever closed it. */
  onClosed(pluginId: string, listener: (tab: PluginBrowserTab) => void): () => void
}

declare module "@/lib/modules/ports" {
  interface PortMap {
    "plugin-page-tabs": PluginPageTabsPort
  }
}
