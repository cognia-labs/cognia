/**
 * The one error type the plugin settings APIs throw (configuration scopes,
 * secrets, tool switches, the network allowlist, config tests). `code` is
 * stable so the UI can translate it; `message` is for logs only.
 */

export type PluginSettingsErrorCode =
  /** No installed plugin has this id. */
  | "not-installed"
  /** This client mirrors a host; the host owns plugin settings. */
  | "mirrored-client"
  /** An allowlist entry is not a host name (see `details.invalid`). */
  | "invalid-domain"
  /** A tool the plugin neither declares nor registered. */
  | "unknown-tool"
  /** The OS keychain refused a read or write; nothing was saved. */
  | "secret-store-unavailable"
  /** No workspace is active, or it binds no cogset. */
  | "workspace-unavailable"
  /** The workspace's cogset does not include this plugin. */
  | "not-a-member"
  /** A config path that is empty or names no field. */
  | "invalid-path"
  /** The plugin declares no `configTest`. */
  | "no-config-test"
  /** The config fails the plugin's schema (see `details.fields`); nothing was saved. */
  | "invalid-config"
  /** This runtime cannot read environment variables, so `$ENV:` references never resolve. */
  | "environment-unsupported"

export class PluginSettingsError extends Error {
  readonly code: PluginSettingsErrorCode
  readonly pluginId: string
  readonly details?: Record<string, unknown>

  constructor(
    code: PluginSettingsErrorCode,
    pluginId: string,
    message: string,
    options: { details?: Record<string, unknown>; cause?: unknown } = {}
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = "PluginSettingsError"
    this.code = code
    this.pluginId = pluginId
    if (options.details) this.details = options.details
  }
}

/** True when `error` is a {@link PluginSettingsError}, optionally with `code`. */
export function isPluginSettingsError(
  error: unknown,
  code?: PluginSettingsErrorCode
): error is PluginSettingsError {
  return error instanceof PluginSettingsError && (code === undefined || error.code === code)
}
