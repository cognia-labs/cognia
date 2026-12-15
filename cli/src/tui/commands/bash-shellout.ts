/**
 * Pure helpers for the `!command` shell-out (Claude-Code style). A leading `!`
 * on the submitted line runs the rest as a local shell command and shows the
 * output as a cell — no model round-trip. The actual spawn lives in
 * `agent/run-shell.ts` (injectable); this module is the pure parse + format.
 */
import { CLI_BASH_ANALYSIS_PROMPT } from "@/lib/agent/prompts/cli-prompts"
import { resolvePrompt } from "@/lib/prompts/resolve"
import type { PromptResolutionContext } from "@/lib/prompts/types"
import type { ShellResult } from "../../agent/run-shell"

export interface ParsedBang {
  command: string
  /** True for `!!cmd` (silent: runs locally without injecting output into model context, P42). */
  silent: boolean
}

/** Parse `!cmd` (context-injected) vs `!!cmd` (silent, not injected), or null (P42). */
export function parseBangMode(text: string): ParsedBang | null {
  if (!text.startsWith("!")) return null
  const silent = text.startsWith("!!")
  const command = text.slice(silent ? 2 : 1).trim()
  return command.length > 0 ? { command, silent } : null
}

/** Extract the command from a `!command` or `!!command` line, or null when it is not one. */
export function parseBang(text: string): string | null {
  return parseBangMode(text)?.command ?? null
}

/** Detect simple `!cd <dir>` (which should change the session CWD directly) vs
 * compound commands like `!cd foo && ls` (P42). */
export function parseBangCd(
  command: string
): { kind: "cd"; dir: string } | { kind: "compound-cd" } | null {
  const trimmed = command.trim()
  if (!/^cd(?:\s|$)/.test(trimmed)) return null
  if (/[;&|<>`]|\$\(/.test(trimmed)) return { kind: "compound-cd" }
  const rest = trimmed.slice(2).trim()
  const unquoted =
    (rest.startsWith('"') && rest.endsWith('"')) || (rest.startsWith("'") && rest.endsWith("'"))
      ? rest.slice(1, -1)
      : rest
  return { kind: "cd", dir: unquoted || "~" }
}

const BASH_CONTEXT_MAX_CHARS = 4000

/** Format a completed `!command` result as a compact context block for the next
 * model turn (P42). */
export function formatBashContextNote(entry: {
  command: string
  output: string
  exitCode?: number
}): string {
  const raw = entry.output.trim()
  const body =
    raw.length > BASH_CONTEXT_MAX_CHARS
      ? `${raw.slice(0, BASH_CONTEXT_MAX_CHARS)}\n… [truncated]`
      : raw || "[no output]"
  const exit = entry.exitCode !== undefined ? ` (exit ${entry.exitCode})` : ""
  return `<shell_output command="${entry.command.replace(/"/g, "&quot;")}"${exit ? ` exit="${entry.exitCode}"` : ""}>\n${body}\n</shell_output>`
}

/** Format a shell result into the cell body: stdout, then stderr, then a
 * non-zero exit-code note (or an interrupted note when Ctrl+C killed it). */
export function formatBashResult(result: ShellResult): string {
  const parts: string[] = []
  if (result.stdout.trim()) parts.push(result.stdout.replace(/\n+$/, ""))
  if (result.stderr.trim()) parts.push(result.stderr.replace(/\n+$/, ""))
  if (result.aborted) parts.push("[interrupted]")
  else if (result.code !== 0) parts.push(`[exit ${result.code}]`)
  return parts.join("\n") || "[no output]"
}

/**
 * Build the prompt sent to the agent when the user asks it to debug the last
 * failed `!command` (`/analyze`). Carries the command, exit code, and captured
 * output so the model has the full context without re-running anything. The
 * wording is the `developer.cli.bash-analysis` slot (ADR-0236).
 */
export function buildBashAnalysisPrompt(
  failure: {
    command: string
    output: string
    exitCode?: number
  },
  context: PromptResolutionContext = {}
): string {
  const exit = failure.exitCode !== undefined ? ` (exit code ${failure.exitCode})` : ""
  const output = failure.output.trim() || "[no output]"
  return resolvePrompt(CLI_BASH_ANALYSIS_PROMPT, {
    context,
    values: { exit, command: failure.command, output },
  }).text
}
