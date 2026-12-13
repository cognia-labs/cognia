/**
 * Decode a Tauri `invoke()` rejection into a structured, retry-aware error.
 *
 * Rust commands are migrating from `Result<_, String>` to the object envelope
 * `{ code, message, retryable }` (`src-tauri/src/command_error.rs`; the
 * scheduler commands are the first adopters, `VscodeCommandError` shares the
 * shape). `parseInvokeError` is the single tolerant seam: it decodes the
 * envelope when present and degrades gracefully for legacy plain-string /
 * Error rejections, so callers never need to know which era a command is in.
 *
 * Mirrors the companion transport's `CompanionError`
 * (`lib/tauri/transport-companion.ts`) — same code/retryable vocabulary.
 */

import { isProblem } from "./companion-problem"

export interface ParsedCommandError {
  /** Stable snake_case code; "unknown" for legacy plain-string rejections. */
  code: string
  message: string
  /** False when unknown — never invent retryability. */
  retryable: boolean
  /** True when the rejection carried a structured envelope. */
  structured: boolean
}

export interface CommandErrorEnvelope {
  code: string
  message: string
  retryable?: boolean
}

export function isCommandErrorEnvelope(value: unknown): value is CommandErrorEnvelope {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.code === "string" &&
    typeof v.message === "string" &&
    (v.retryable === undefined || typeof v.retryable === "boolean")
  )
}

export function parseInvokeError(err: unknown): ParsedCommandError {
  // A Host refusal that crossed the companion transport arrives as the one
  // problem document (ADR-0175). Its `detail` is the message.
  if (isProblem(err)) {
    return { code: err.code, message: err.detail, retryable: err.retryable, structured: true }
  }
  if (isCommandErrorEnvelope(err)) {
    return {
      code: err.code,
      message: err.message,
      retryable: err.retryable === true,
      structured: true,
    }
  }
  if (err instanceof Error) {
    return { code: "unknown", message: err.message, retryable: false, structured: false }
  }
  if (typeof err === "string") {
    return { code: "unknown", message: err, retryable: false, structured: false }
  }
  return { code: "unknown", message: String(err), retryable: false, structured: false }
}

/**
 * Error subclass carrying the decoded envelope — for wrappers that re-throw
 * so downstream `instanceof Error` / `.message` handling keeps working while
 * `code`/`retryable` become available to callers that look for them.
 */
export class CommandInvokeError extends Error {
  readonly code: string
  readonly retryable: boolean
  readonly structured: boolean

  constructor(parsed: ParsedCommandError) {
    super(parsed.message)
    this.name = "CommandInvokeError"
    this.code = parsed.code
    this.retryable = parsed.retryable
    this.structured = parsed.structured
  }
}

/** Re-throw helper: `invoke(...).catch(rethrowInvokeError)`. */
export function rethrowInvokeError(err: unknown): never {
  throw new CommandInvokeError(parseInvokeError(err))
}

/**
 * The one window granted every registered application command:
 * `src-tauri/capabilities/default.json` gives it `allow-all-app-commands`,
 * which `src-tauri/build.rs` (`sync_app_command_grant`) regenerates from the
 * `generate_handler!` list on every build.
 */
const ALL_COMMANDS_WINDOW_LABEL = "main"

/**
 * Whether `error` is Tauri refusing `command` because this desktop build does
 * not register it at all, as opposed to a registered command that ran and
 * failed, or one the calling window may not call. Only the first means "this
 * build has no such native side"; every other rejection must propagate.
 *
 * The app declares an ACL manifest (`src-tauri/build.rs` → `AppManifest`), so
 * Tauri 2 checks the ACL before it looks for a handler
 * (`tauri::webview::Webview::on_message`) and rejects `invoke` with a plain
 * string. The three answers that mean "not registered", matched exactly:
 *
 * - `Command <name> not found`: no handler claimed a command the ACL let
 *   through.
 * - `<name> not allowed. Command not found` (debug builds,
 *   `RuntimeAuthority::resolve_access_message`): no permission in the app
 *   manifest names the command. The generated `allow-all-app-commands` names
 *   every registered one, so this holds in any window.
 * - `Command <name> not allowed by ACL` (release builds): the same refusal
 *   without its detail. A registered command a least-privilege window is not
 *   granted gets the same text, so it counts only when `windowLabel` is the
 *   main window, which is granted every registered command (no capability
 *   denies one). Anywhere else it propagates.
 */
export function isUnregisteredCommandError(
  error: unknown,
  command: string,
  windowLabel: string
): boolean {
  const message = typeof error === "string" ? error : error instanceof Error ? error.message : null
  if (message === null) return false
  if (message === `Command ${command} not found`) return true
  if (message === `${command} not allowed. Command not found`) return true
  return (
    message === `Command ${command} not allowed by ACL` && windowLabel === ALL_COMMANDS_WINDOW_LABEL
  )
}
