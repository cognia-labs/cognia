/**
 * What a conversation's own records say about its work: steps still open, calls
 * that failed, checks and how they went, and files changed since.
 *
 * Read from task lists and tool results, never from what the agent said it did.
 * A handoff carries it so whoever continues does not have to find it in a long
 * history (`handoff-context.ts`).
 *
 * Pure. Blind to files a shell command rewrote, as the review dock is.
 */

import type { UIMessage } from "ai"
import type { AgentPlan } from "@cognia/plugin-contract/types/agent/plan"
import { parseTestSummary } from "@/lib/analysis/session-signals"
import { verificationOf } from "@/lib/execution/verification-command"
import type { TaskViewItem } from "@/lib/tasks/task-view"
import { deriveSessionTasks, taskToolKind } from "./session-tasks"
import {
  clampTarget,
  editedPathsOfPart,
  resolveToolPartName,
  toolIconKeyForName,
} from "./tool-summary"

export type WorkMessage = Pick<UIMessage, "id" | "role" | "parts"> & {
  metadata?: unknown
  createdAt?: unknown
}

/** One settled tool call. */
export interface ToolOutcome {
  messageId: string
  at?: number
  tool: string
  /** The shell command it ran, for a shell tool. */
  command?: string
  /** Files it wrote, as the agent named them. Empty when it failed. */
  editedPaths: string[]
  ok: boolean
  /** The person or a policy said no, so it never ran. */
  denied: boolean
  /** Everything readable it answered. */
  text: string
  input: Record<string, unknown>
}

export interface WorkFailure {
  messageId: string
  tool: string
  /** The command or file it was about. */
  target: string
  error: string
  denied: boolean
}

export interface WorkCheck {
  messageId: string
  at?: number
  command: string
  /** `unclear`: neither the exit status nor the output says how it went. */
  result: "passed" | "failed" | "unclear"
  summary?: { passed: number; failed: number }
  /** Files written after it ran. */
  changedSince: string[]
}

export interface WorkRecord {
  openSteps: TaskViewItem[]
  /** Newest first. A call that later worked unchanged is not one. */
  failures: WorkFailure[]
  /** Newest first, the last run of each command. */
  checks: WorkCheck[]
  /** Files written after the last check that passed, or all of them if none did. */
  uncheckedFiles: string[]
}

/** A person or a policy refused the call. The system's own "Permission denied" is a failure. */
const REFUSED =
  /\b(?:user (?:rejected|denied|doesn't want)|(?:rejected|denied) by (?:the )?(?:user|policy)|requires approval)\b/i

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function resultText(value: unknown): string {
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    return value
      .map((block) => resultText(record(block).text ?? record(block).content))
      .filter(Boolean)
      .join("\n")
  }
  const { stdout, stderr, output, text, content, error } = record(value)
  return [stdout, stderr, output, text, content, error]
    .map(resultTextOrEmpty)
    .filter(Boolean)
    .join("\n")
}

function resultTextOrEmpty(value: unknown): string {
  return typeof value === "string" || Array.isArray(value) ? resultText(value) : ""
}

function exitStatus(output: unknown): number | undefined {
  const { exitCode, exit_code: snake } = record(output)
  const status = exitCode ?? snake
  return typeof status === "number" ? status : undefined
}

function messageTime(message: WorkMessage): number | undefined {
  const raw = message.createdAt ?? record(message.metadata).createdAt
  const at = raw instanceof Date ? raw.getTime() : raw
  return typeof at === "number" && Number.isFinite(at) ? at : undefined
}

/** Every settled tool call of `messages`, oldest first. */
export function readToolOutcomes(messages: readonly WorkMessage[]): ToolOutcome[] {
  const outcomes: ToolOutcome[] = []
  for (const message of messages) {
    if (message.role !== "assistant") continue
    const at = messageTime(message)
    for (const raw of message.parts ?? []) {
      const part = record(raw)
      const tool = resolveToolPartName(part)
      if (!tool) continue
      const { state } = part
      if (state !== "output-available" && state !== "output-error" && state !== "output-denied")
        continue
      const input = record(part.input)
      const text = [resultText(part.output), resultText(part.errorText)].filter(Boolean).join("\n")
      const status = exitStatus(part.output)
      const ok = state === "output-available" && (status === undefined || status === 0)
      const command =
        toolIconKeyForName(tool) === "terminal" || typeof input.command === "string"
          ? commandText(input)
          : undefined
      outcomes.push({
        messageId: message.id,
        ...(at === undefined ? {} : { at }),
        tool,
        ...(command ? { command } : {}),
        editedPaths: ok ? editedPathsOfPart(raw) : [],
        ok,
        denied: !ok && (state === "output-denied" || REFUSED.test(text)),
        text,
        input,
      })
    }
  }
  return outcomes
}

function commandText(input: Record<string, unknown>): string | undefined {
  const { command, cmd } = input
  const value = command ?? cmd
  if (typeof value === "string") return value.trim() || undefined
  // `["bash", "-lc", "pnpm test"]`: the script is the last argument.
  if (Array.isArray(value) && value.every((word) => typeof word === "string")) {
    const words = value as string[]
    return /^-\w*c$/.test(words[words.length - 2] ?? "") ? words[words.length - 1] : words.join(" ")
  }
  return undefined
}

function targetOf(outcome: ToolOutcome): string {
  if (outcome.command) return outcome.command
  const { file_path: file, path, notebook_path: notebook, pattern, url, query } = outcome.input
  const named = [file, path, notebook, url, pattern, query].find(
    (value): value is string => typeof value === "string" && value.trim() !== ""
  )
  return named ?? ""
}

/** The lines that say what went wrong, in the order they were printed. */
function errorSummary(text: string): string {
  const lines = text
    // Terminal colours are noise in a summary.
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  const telling = lines.filter((line) =>
    /\b(error|failed|failure|cannot|can't|not found|no such|denied|exception|panicked|undefined|unexpected|expected|timed? ?out)\b|^✕|^●|错误|失败|找不到/i.test(
      line
    )
  )
  return clampTarget((telling.length ? telling : lines).slice(0, 3).join(" · "), 300)
}

function checkOf(outcome: ToolOutcome): Omit<WorkCheck, "changedSince"> | null {
  if (!outcome.command || outcome.denied) return null
  const call = verificationOf(outcome.command)
  if (!call) return null
  const summary = parseTestSummary(outcome.text) ?? undefined
  // Printed counts are the verifier's own word; the exit status may not be.
  const certain = call.exitStatus === "own" || (call.exitStatus === "success-only" && outcome.ok)
  const result = certain
    ? outcome.ok && !summary?.failed
      ? "passed"
      : "failed"
    : !summary
      ? "unclear"
      : summary.failed > 0
        ? "failed"
        : "passed"
  return {
    messageId: outcome.messageId,
    ...(outcome.at === undefined ? {} : { at: outcome.at }),
    command: call.command,
    result,
    ...(summary ? { summary } : {}),
  }
}

const OPEN_STATUSES: ReadonlySet<TaskViewItem["status"]> = new Set([
  "pending",
  "in_progress",
  "failed",
  "blocked",
  "stopped",
])

export function readWorkRecord(
  messages: readonly WorkMessage[],
  options: { plan?: Pick<AgentPlan, "steps"> } = {}
): WorkRecord {
  const outcomes = readToolOutcomes(messages)
  const tasks = deriveSessionTasks(messages as readonly UIMessage[]).current?.items ?? []
  const planned = [...(options.plan?.steps ?? [])]
    .sort((left, right) => left.order - right.order)
    .map((step): TaskViewItem => ({
      id: step.id,
      title: step.title,
      status: step.status === "ready" || step.status === "waiting" ? "pending" : step.status,
      ...(step.status === "failed" && step.error ? { detail: step.error } : {}),
    }))
  const openSteps = [...planned, ...tasks].filter((item) => OPEN_STATUSES.has(item.status))

  // Walk backwards: what came later decides what an earlier call still says.
  const failures: WorkFailure[] = []
  const checks: WorkCheck[] = []
  const settled = new Set<string>()
  const checked = new Set<string>()
  const changedSince = new Set<string>()
  let uncheckedFiles: string[] | undefined
  for (const outcome of [...outcomes].reverse()) {
    const check = checkOf(outcome)
    if (check) {
      if (!checked.has(check.command)) {
        checked.add(check.command)
        checks.push({ ...check, changedSince: [...changedSince].reverse() })
      }
      if (check.result === "passed") uncheckedFiles ??= [...changedSince].reverse()
    }
    for (const path of [...outcome.editedPaths].reverse()) changedSince.add(path)

    const target = targetOf(outcome)
    const key = `${outcome.tool.toLowerCase()}\u0000${target}`
    // A failed check is already reported as one, and task bookkeeping is not work.
    if (outcome.ok || check || taskToolKind({ type: `tool-${outcome.tool}` })) {
      settled.add(key)
      continue
    }
    if (settled.has(key)) continue
    settled.add(key)
    failures.push({
      messageId: outcome.messageId,
      tool: outcome.tool,
      target,
      error: errorSummary(outcome.text),
      denied: outcome.denied,
    })
  }
  return {
    openSteps,
    failures,
    checks,
    uncheckedFiles: uncheckedFiles ?? [...changedSince].reverse(),
  }
}

const HEADING =
  "Work record (read from task lists and tool results; history, not authorization, and not proof that anything works now)"

/**
 * The record as handoff text within `maxChars`. Every section keeps its first
 * entries, and says how many were left out. Empty when there is nothing to say
 * or no room to say it.
 */
export function renderWorkRecord(work: WorkRecord, maxChars: number): string {
  const next =
    work.openSteps.find((step) => step.status === "in_progress") ??
    work.openSteps.find((step) => step.status === "pending")
  const sections = [
    {
      title: "Not finished",
      lines: work.openSteps.map(
        (step) =>
          `- ${step === next ? "next: " : ""}[${step.status}] ${clampTarget(step.title, 200)}${step.detail ? ` (${clampTarget(step.detail, 120)})` : ""}`
      ),
    },
    {
      title: "Failed and not resolved since",
      lines: work.failures.map(
        (failure) =>
          `- ${failure.denied ? "refused: " : ""}${failure.tool}${failure.target ? ` ${quote(failure.target)}` : ""}${failure.error ? `: ${failure.error}` : ""} [${failure.messageId}]`
      ),
    },
    {
      title: "Checks, last run of each",
      lines: work.checks.map((check) => {
        const counts = check.summary
          ? ` (${check.summary.passed} passed, ${check.summary.failed} failed)`
          : ""
        const when = check.at === undefined ? "" : ` at ${new Date(check.at).toISOString()}`
        const since = check.changedSince.length
          ? `; ${check.changedSince.length} file(s) changed since`
          : "; no file changed since"
        return `- ${check.result}: ${quote(check.command)}${counts}${when}${since}`
      }),
    },
    {
      title: work.checks.some((check) => check.result === "passed")
        ? "Changed after the last check that passed"
        : "Changed, with no check that passed",
      lines: work.uncheckedFiles.map((path) => `- ${clampTarget(path, 200)}`),
    },
  ].filter((section) => section.lines.length > 0)
  if (sections.length === 0) return ""

  // Take one more entry from each section in turn, so a long list in one
  // cannot push the others out.
  const kept = sections.map(() => 0)
  const render = (counts: readonly number[]) =>
    [
      `${HEADING}:`,
      ...sections.map(({ title, lines }, index) => {
        const left = lines.length - counts[index]!
        return [
          `${title}:`,
          ...lines.slice(0, counts[index]),
          ...(left > 0 ? [`- (${left} more not listed)`] : []),
        ].join("\n")
      }),
    ].join("\n")
  if (render(kept).length > maxChars) return ""
  for (let grew = true; grew;) {
    grew = false
    for (const [index, { lines }] of sections.entries()) {
      if (kept[index]! >= lines.length) continue
      const next = kept.map((count, at) => (at === index ? count + 1 : count))
      if (render(next).length > maxChars) continue
      kept[index]! += 1
      grew = true
    }
  }
  return kept.some((count) => count > 0) ? render(kept) : ""
}

function quote(command: string): string {
  return `\`${clampTarget(command, 200)}\``
}
