/**
 * Renderer-side wrappers around the `resolve_cli_home` / `write_cli_home_file`
 * Tauri commands (see `src-tauri/src/cli_bridge/mod.rs`).
 *
 * These back the desktop→CLI push: the desktop resolves the cognia CLI home
 * (`$COGNIA_HOME` or `~/.cognia`) and writes config / credentials / history
 * files there so the standalone `cognia-agent` CLI sees the same setup without
 * a second login. Both no-op gracefully outside Tauri.
 */

import { invoke } from "@tauri-apps/api/core"

import { loggers } from "@cognia/logging"
import { isTauri } from "@/lib/tauri"

const log = loggers.tray // shared "desktop tooling" channel — same as cli-bridge/status

/**
 * Resolve the absolute cognia CLI home directory, or `null` when running
 * outside Tauri or when the OS home dir is unresolvable. The CLI reads its
 * config/credentials/history from this directory.
 */
export async function resolveCliHome(): Promise<string | null> {
  if (!isTauri()) return null
  try {
    const home = await invoke<string | null>("resolve_cli_home")
    return typeof home === "string" && home.length > 0 ? home : null
  } catch (err) {
    log.warn("resolve_cli_home failed", { error: String(err) })
    return null
  }
}

/**
 * What a caller read before it merged: the file's text, or `null` when it read
 * no file (absent, or the read failed).
 */
export interface CliHomeFileExpectation {
  content: string | null
}

/**
 * Error prefix the Rust side uses when a checked write found the file changed
 * since it was read (`CLI_HOME_FILE_CHANGED` in `crates/cognia-agents/src/cli_home.rs`).
 */
export const CLI_HOME_FILE_CHANGED = "cli_home_file_changed"

/** Whether a write was refused because the file changed since it was read. */
export function isCliHomeFileChanged(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.startsWith(CLI_HOME_FILE_CHANGED)
}

/**
 * Write `content` to `<cli-home>/<fileName>`, creating the home dir if absent.
 * `fileName` must be a bare filename (the Rust side rejects separators / `..`).
 * When `secret` is true the file is given owner-only (0600) perms on unix —
 * use it for `credentials.json`. With `expected`, the write happens under the
 * file's lock only while the file is still what was read; otherwise it is
 * refused (see {@link isCliHomeFileChanged}). Throws on failure so callers can
 * report it.
 */
export async function writeCliHomeFile(
  fileName: string,
  content: string,
  secret: boolean,
  expected?: CliHomeFileExpectation
): Promise<void> {
  await invoke("write_cli_home_file", {
    fileName,
    content,
    secret,
    ...(expected ? { expected } : {}),
  })
}
