// Shared per-tool execution deadline for READ-ONLY built-in tools.
//
// Read-only file tools (`content_search`, `file_search`, `glob`, `grep`,
// `read`, the git read tools, `lsp_*`, …) walk the workspace with NO internal
// deadline, so a huge / cyclic tree makes their handler hang effectively
// forever. While a tool is "in flight" the run-and-capture idle watchdog stays
// PAUSED, so without a per-tool net the whole turn only died at the wall-clock
// (the "session … did not end within 300000ms" users hit). Now that the
// interactive TUI turn disables that wall-clock, this net is the real backstop
// against a hung read-only tool — and it must cover BOTH dispatch channels:
//   • ai-sdk path — the ai-sdk adapter bounds the handler at execute time and
//     surfaces a thrown `tool-error`;
//   • Anthropic path and the MCP tool bridge — wrap the def handler at
//     registration time and surface an `isError` CallToolResult.
// Both pass the call deadline to the handler alongside the caller's signal.
// Exec tools (bash / shell / process / git-run) self-bound with their own
// timeout, so they are NEVER bounded here — only `READ_ONLY_TOOL_NAMES`.

import type { ToolDefinition, ToolHandlerExtra, WrappedToolDefinition } from "../kernel/define.ts"
import { toolError } from "../kernel/result.ts"

/**
 * Default per-tool execution budget in ms. Single source of truth shared by
 * both dispatch channels so they never drift. `0` / non-finite disables the net.
 */
export const DEFAULT_BUILTIN_TOOL_TIMEOUT_MS = 120_000

/**
 * The recoverable error text shown to the model when a read-only tool (named
 * bare) blows its budget of `ms`. Kept here so both channels emit
 * byte-identical wording.
 */
export function toolBudgetMessage(name: string, ms: number): string {
  return (
    `tool "${name}" exceeded its ${ms}ms execution budget and was abandoned — ` +
    "the target is likely too large to scan; narrow the directory/pattern or raise " +
    "`toolExecutionTimeoutMs`."
  )
}

class ReadDeadlineError extends Error {}

/** One deadline on both rails. Resolve the race even for a handler which
 * ignores its signal, and stop cooperative work before returning to the caller. */
export async function runWithReadDeadline(
  def: Pick<ToolDefinition, "name" | "handler">,
  args: unknown,
  extra: ToolHandlerExtra | undefined,
  timeoutMs: number
): Promise<unknown> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return def.handler(args, extra)
  const controller = new AbortController()
  const signal = extra?.signal
    ? AbortSignal.any([extra.signal, controller.signal])
    : controller.signal
  signal.throwIfAborted()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new ReadDeadlineError(toolBudgetMessage(def.name, timeoutMs))
      reject(error)
      controller.abort(error)
    }, timeoutMs)
  })
  try {
    return await Promise.race([def.handler(args, { ...extra, signal }), deadline])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Wrap ONE tool def's handler with the read-only execution deadline, returning a
 * NEW def (the original is never mutated). Tools not in `readOnly`, and any tool
 * when `timeoutMs` is `0` / non-finite, are returned untouched.
 *
 * On timeout the wrapped handler RESOLVES with an `isError` CallToolResult — the
 * shape the Anthropic-path MCP server expects. The ai-sdk path's
 * `builtinDefToAiSdkTool` already converts an `isError` result into a thrown
 * `execute` (→ AI SDK `tool-error`), so both channels stay consistent. A handler
 * that resolves or rejects BEFORE the deadline passes through unchanged.
 */
export function wrapHandlerWithReadOnlyTimeout<D extends ToolDefinition>(
  def: D,
  timeoutMs: number,
  readOnly: ReadonlySet<string>
): WrappedToolDefinition<D> {
  if (!def || typeof def.handler !== "function") return def
  if (!readOnly || !readOnly.has(def.name)) return def
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return def

  const wrapped = async (args: unknown, extra?: ToolHandlerExtra): Promise<unknown> => {
    try {
      return await runWithReadDeadline(def, args, extra, timeoutMs)
    } catch (err) {
      if (err instanceof ReadDeadlineError)
        return toolError(err.message, undefined, { kind: "timeout" })
      throw err
    }
  }
  return { ...def, handler: wrapped }
}

/**
 * Map a list of tool defs through {@link wrapHandlerWithReadOnlyTimeout}. Returns
 * the same array reference when the net is disabled (`0` / non-finite) so the
 * common "no budget" path allocates nothing.
 */
export function wrapDefsWithReadOnlyTimeout<D extends ToolDefinition>(
  defs: readonly D[],
  timeoutMs: number,
  readOnly: ReadonlySet<string>
): readonly WrappedToolDefinition<D>[] {
  if (!Array.isArray(defs)) return defs
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return defs
  return defs.map((def) => wrapHandlerWithReadOnlyTimeout(def, timeoutMs, readOnly))
}
