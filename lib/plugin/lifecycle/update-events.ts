/**
 * Zero-dependency event constants and payload types for plugin auto-update
 * notifications.
 *
 * Kept separate from `updater.ts` so root-mounted UI listeners such as
 * `PluginUpdateToaster` can bind to `PLUGIN_UPDATES_AVAILABLE_EVENT` without
 * pulling `PluginUpdater`, `PluginManager`, `semver`, `PluginMarketplace`, or
 * `browser-builtin-assets.generated.json` into the initial layout bundle.
 */

export interface CogsetPin {
  cogsetId: string
  cogsetName: string
  pinnedVersion: string
}

export interface UpdateInfo {
  pluginId: string
  currentVersion: string
  latestVersion: string
  changelog?: string
  releaseDate?: Date
  downloadSize?: number
  breaking?: boolean
  minAppVersion?: string
  /**
   * Set when the active cogset pins this plugin to another version (ADR-0209).
   * Auto-update never installs such an update; it is offered to the user.
   */
  pinnedByCogset?: CogsetPin
  /**
   * Set when the package comes from a GitHub repository, which signs nothing.
   * Auto-update never installs such an update; it is offered to the user.
   */
  unsigned?: true
}

/**
 * Fired when "notify only" auto-update finds something. Exported with its
 * detail type so the listener binds to the same name rather than a string
 * literal it can silently mistype.
 */
export const PLUGIN_UPDATES_AVAILABLE_EVENT = "plugin:updates-available"

export interface PluginUpdatesAvailableDetail {
  updates: UpdateInfo[]
}
