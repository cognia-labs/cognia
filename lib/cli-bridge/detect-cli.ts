/**
 * Renderer-side wrapper around the `detect_binary` Tauri command
 * (`src-tauri/src/cli_bridge/detect.rs`). Probes whether an external CLI
 * is present on the host and what version it reports.
 *
 * On web / Capacitor the bridge can't spawn a process, so we short-circuit
 * to `available: false, error: "web"` — callers gate the surrounding UI
 * with `isTauri()` the same way `lib/cli-bridge/status.ts` does.
 */

import { invoke } from "@tauri-apps/api/core"

import { isTauri } from "@/lib/tauri"
import { loggers } from "@cognia/logging"

const log = loggers.tray // shared "desktop tooling" channel

export interface BinaryDetectionResult {
  available: boolean
  version: string | null
  path: string | null
  error: string | null
}

const WEB_RESULT: BinaryDetectionResult = {
  available: false,
  version: null,
  path: null,
  error: "web",
}

/**
 * Probe a binary by name. `versionArg` defaults to `--version` on the
 * native side. Never throws — an unreachable IPC layer or a sandboxed
 * runtime resolves to `available: false`.
 */
export async function detectCli(name: string, versionArg?: string): Promise<BinaryDetectionResult> {
  if (!isTauri()) return WEB_RESULT
  try {
    const raw = await invoke<{
      available: boolean
      version?: string
      path?: string
      error?: string
    }>("detect_binary", { name, versionArg: versionArg ?? null })
    return {
      available: Boolean(raw?.available),
      version: typeof raw?.version === "string" ? raw.version : null,
      path: typeof raw?.path === "string" ? raw.path : null,
      error: typeof raw?.error === "string" ? raw.error : null,
    }
  } catch (err) {
    log.warn("detect_binary failed", { name, error: String(err) })
    return { available: false, version: null, path: null, error: String(err) }
  }
}

/**
 * Forget what the native side last found for `name`, so the next probe sees a
 * program that was installed a moment ago. It keeps an answer for five minutes.
 */
export async function forgetDetectedCli(name: string): Promise<void> {
  if (!isTauri()) return
  try {
    await invoke("detect_binary_invalidate", { name })
  } catch (err) {
    log.warn("detect_binary_invalidate failed", { name, error: String(err) })
  }
}

export { satisfiesMinVersion } from "./minimum-version"
