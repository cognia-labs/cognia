/**
 * How a Host refuses a paired client's plugin toggle (ADR-0260 §8).
 *
 * The Host's `plugin_set_enabled` arm (`lib/companion/desktop-write-source.ts`)
 * used to fall back to writing `plugins.enabled` when its plugin manager was
 * unavailable or did not know the plugin. The manager's lifecycle intent is
 * the authoritative value, so the caller was told the toggle succeeded while
 * nothing changed. Now it throws a {@link PluginToggleRefusal}, whose message
 * starts with the code's sentinel. The companion RPC maps each sentinel onto
 * its own error code with the sentinel stripped
 * (`map_desktop_write_bridge_error` in `crates/cognia-companion-rpc/src/rpc.rs`),
 * so the client's queue gives up on a refusal that cannot change, and its
 * mirror reads the Host's rows again (`./mirrored-toggle-receipt.ts`).
 */

/** Why the Host did not apply the toggle. */
export type PluginToggleRefusalCode =
  /** No plugin manager runs on the Host now (still starting, or none here). */
  | "plugin_manager_unavailable"
  /** The Host's plugin manager does not know this plugin. */
  | "plugin_not_found"
  /**
   * This start holds the plugin back (ADR-0260 §2). The intent is kept for
   * the next start; the plugin does not run in this one.
   */
  | "plugin_startup_held"

/** The message prefix the RPC layer matches, per code. */
export const PLUGIN_TOGGLE_REFUSAL_SENTINELS: Readonly<Record<PluginToggleRefusalCode, string>> = {
  plugin_manager_unavailable: "[PLUGIN_MANAGER_UNAVAILABLE]",
  plugin_not_found: "[PLUGIN_NOT_FOUND]",
  plugin_startup_held: "[PLUGIN_STARTUP_HELD]",
}

export class PluginToggleRefusal extends Error {
  constructor(
    readonly code: PluginToggleRefusalCode,
    readonly detail: string
  ) {
    super(`${PLUGIN_TOGGLE_REFUSAL_SENTINELS[code]} ${detail}`)
    this.name = "PluginToggleRefusal"
  }
}
