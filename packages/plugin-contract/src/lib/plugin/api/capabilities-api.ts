/**
 * The plugin contract's share of `lib/plugin/api/capabilities-api.ts`, which re-exports these.
 */
import type { Platform } from "../../platform/detect"
import type { PluginSecretsBackend } from "../../../types/plugin/plugin"

export interface PluginCapabilitiesAPI {
  /** True when the host is the Tauri desktop shell. */
  tauri: boolean
  /** Only true when ctx.shell.spawn has a process backend. Older Hosts omit it. */
  shellSpawn?: boolean
  /**
   * True when `ctx.persistentProcesses.start` can run something here: the desktop
   * app on macOS or Linux, for a plugin that declares `persistentProcesses`.
   * Older Hosts omit it.
   */
  persistentProcesses?: boolean
  /** True when the host is the Capacitor mobile shell. */
  mobile: boolean
  /** True when the host is a regular web browser (no Tauri, no Capacitor). */
  web: boolean
  /** True whenever a DOM is reachable — false in SSR or worker contexts. */
  browser: boolean
  /**
   * Discriminated platform string, the `Platform` from
   * `lib/platform/detect`. Useful for switch-based dispatch.
   */
  platform: Platform
  /**
   * Where `ctx.secrets` stores values at rest: OS keyring (desktop),
   * AES-GCM-encrypted IndexedDB (browser/mobile), or in-memory only. A
   * security-sensitive plugin can refuse to run on a weaker backend.
   */
  secretsBackend: PluginSecretsBackend
}
