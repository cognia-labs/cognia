// Submit-time orchestrator for a parsed composer input. Given the ordered
// segment list from `parseSegments`, it runs action commands in order, expands
// template commands, accumulates per-turn command overrides, and assembles the
// outgoing message text. Kept pure (no Zustand / sonner / React) so it is
// unit-testable in isolation; the composer supplies the command map, a
// `SlashContext` factory and `applyTemplate`, and applies the result (store
// write + toast) itself.

import type { InputSegment } from "./parse-segments"
import type { SlashCommand } from "./builtin"

export interface PendingCommandOverrides {
  model?: string
  allowedTools?: string[]
  paths?: string[]
}

export interface RunSegmentsDeps {
  /** Live name → command lookup (BUILTIN + custom). */
  commandMap: Map<string, SlashCommand>
  /**
   * Execute an ACTION command (one carrying a `handler`). The composer supplies
   * this so the context-rich `SlashContext` construction + error toast stay in
   * one place (`handleSlashCommand`). A throw is isolated into `errors` and does
   * not abort the rest of the batch. Returning false cancels the batch.
   */
  runAction: (command: SlashCommand, args: string) => Promise<void | boolean> | void | boolean
  /** `applyTemplate` from `./builtin` (injected to keep this module pure). */
  applyTemplate: (template: string, args: string) => string
}

export interface CommandError {
  name: string
  message: string
  /**
   * 0-based position among the COMMAND segments of this batch.
   *
   * A name alone cannot identify which command failed: `/model opus /model
   * sonnet` is two occurrences of one name, and the failure chip would
   * otherwise mark both (and number one of them wrong). Optional so a
   * hand-built error still type-checks; the chip falls back to the first
   * same-named command it has not already spoken for.
   */
  occurrence?: number
}

export interface RunSegmentsResult {
  /** The caller cancelled; do not send remaining prose or run more commands. */
  cancelled?: boolean
  /** Final prose to send (template expansions + free text, joined + trimmed). */
  outgoingText: string
  /** Accumulated overrides for the next send, or null when none apply. */
  overrides: PendingCommandOverrides | null
  /** Per-command failures (action handlers that threw); never aborts the batch. */
  errors: CommandError[]
  /** True when at least one action handler ran (affects "send empty turn?"). */
  ranAction: boolean
  /**
   * Occurrences (0-based among this batch's COMMAND segments, like
   * {@link CommandError.occurrence}) of the action commands that ran to
   * completion. What a failed send hands back to the composer must leave them
   * out: retrying the whole input ran a command that had already done its
   * work a second time.
   */
  completedActions: number[]
}

export async function runSegments(
  segments: InputSegment[],
  deps: RunSegmentsDeps
): Promise<RunSegmentsResult> {
  const { commandMap, runAction, applyTemplate } = deps
  const outgoingParts: string[] = []
  const allowedTools = new Set<string>()
  const paths = new Set<string>()
  let model: string | undefined
  let hasOverride = false
  const errors: CommandError[] = []
  const completedActions: number[] = []
  let ranAction = false
  // Counts EVERY command segment, including the ones that never run (unknown,
  // template), so it lines up with the chip row's own `filter(kind ===
  // "command")` walk over the same text.
  let occurrence = -1

  for (const seg of segments) {
    if (seg.kind === "text") {
      const trimmed = seg.value.trim()
      if (trimmed) outgoingParts.push(trimmed)
      continue
    }
    occurrence += 1

    const command = commandMap.get(seg.name)
    if (!command) {
      // Defensive: parser only emits known commands, but if the map drifted,
      // keep the literal text rather than dropping it.
      outgoingParts.push(seg.raw)
      continue
    }

    if (command.handler) {
      ranAction = true
      try {
        if ((await runAction(command, seg.args)) === false) {
          return {
            outgoingText: "",
            overrides: null,
            errors,
            ranAction,
            completedActions,
            cancelled: true,
          }
        }
        completedActions.push(occurrence)
      } catch (err) {
        errors.push({
          name: seg.name,
          occurrence,
          message: err instanceof Error ? err.message : String(err),
        })
      }
      continue
    }

    if (command.template) {
      const filled = applyTemplate(command.template, seg.args)
      if (filled.trim()) outgoingParts.push(filled)
      // `inherit` is how a command file spells "the conversation's model".
      if (command.model && command.model !== "inherit") {
        model = command.model
        hasOverride = true
      }
      command.allowedTools?.forEach((t) => {
        allowedTools.add(t)
        hasOverride = true
      })
      command.paths?.forEach((p) => {
        paths.add(p)
        hasOverride = true
      })
      continue
    }

    // Neither handler nor template — treat the raw text literally.
    outgoingParts.push(seg.raw)
  }

  const overrides: PendingCommandOverrides | null = hasOverride
    ? {
        model,
        allowedTools: allowedTools.size ? [...allowedTools] : undefined,
        paths: paths.size ? [...paths] : undefined,
      }
    : null

  return {
    outgoingText: outgoingParts.join("\n\n").trim(),
    overrides,
    errors,
    ranAction,
    completedActions,
  }
}

/**
 * The input a failed send gives back, minus what already ran.
 *
 * `text` is the submitted input after any first-line mode that ran was taken
 * off; `segments` is the same input as the batch parsed it, and `completed` is
 * {@link RunSegmentsResult.completedActions}. Each completed action command is
 * cut out with its line break, so retrying sends the prose (and any command
 * that failed or never ran) without repeating a command that did its work.
 */
export function withoutCompletedActions(
  text: string,
  segments: readonly InputSegment[],
  completed: readonly number[]
): string {
  if (completed.length === 0) return text
  const done = new Set(completed)
  const cut = new Uint8Array(text.length)
  let occurrence = -1
  for (const seg of segments) {
    if (seg.kind !== "command") continue
    occurrence += 1
    if (done.has(occurrence)) cut.fill(1, seg.start, seg.end)
  }
  // Line by line: a line that held nothing but cut commands (one command, or a
  // same-line chain) goes away with its line break; any other line keeps what
  // was not cut. The user's own blank lines stay where they were.
  const kept: string[] = []
  let lineStart = 0
  while (lineStart <= text.length) {
    const newline = text.indexOf("\n", lineStart)
    const lineEnd = newline === -1 ? text.length : newline
    let remaining = ""
    let touched = false
    for (let i = lineStart; i < lineEnd; i++) {
      if (cut[i]) touched = true
      else remaining += text[i]
    }
    if (!touched || remaining.trim().length > 0) kept.push(touched ? remaining.trim() : remaining)
    if (newline === -1) break
    lineStart = newline + 1
  }
  return kept.join("\n")
}
