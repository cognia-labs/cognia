// Explicit foreground batches reuse Bash execution and its command-level gate.
// No command rewriting, background escape, or claim of whole-task validation.
//
// Execution & result semantics:
//   - Serial execution (`max_concurrency: 1`) is the safe default. Callers may
//     opt into bounded concurrency (`max_concurrency: 2..4`) for explicitly
//     independent checks; per-command authorization remains strictly serialized
//     and every command still passes rewrite validation, sandbox confinement,
//     pre-spawn admission, and the shared batch deadline / cancellation signal.
//   - Tool execution status (`toolStatus: "ok"`, `isError` unset) is separate
//     from the verification `conclusion` ("passed" | "failed" | "incomplete"):
//     a `batch_failed` outcome is a successful business result, not a tool
//     protocol failure, and `_meta["cognia/verification"]` exposes the
//     conclusion directly for UI, audit and telemetry.
//   - Every declared check gets an explicit per-item status (`passed`, `failed`,
//     `timed_out`, `cancelled`, `denied`, `invalid`, `not_executed`) and reason;
//     `pending` lists ONLY subsequent unstarted (`not_executed`) checks.
//   - First-return output budgets keep passed checks compact (status, elapsed,
//     warning lines, short preview) and give failed checks diagnostic tails;
//     longer output spills into the session-bound BashSpillStore with a
//     structured `logRef` kept outside the preview field so compaction trims
//     only previews and preserves status, `pending`, and every `logRef`.

import { z } from "zod"
import { performance } from "node:perf_hooks"
import { tool } from "../../kernel/define.ts"
import { toolText, type ToolResult } from "../../kernel/result.ts"
import { createBashTool, type BashPolicy } from "./bash.ts"
import type { CoreFileToolContext } from "./context.ts"
import { assertToolCallWithinRoots } from "../../../policy/confinement/enforce.ts"
import { getOrCreateSessionBashSpillStore } from "../../state/bash-spill.ts"
import { leadingRecoverableRef } from "../../../shared/text/recoverable-ref.ts"

export const VERIFICATION_BATCH_NAME = "verification_batch"

/** First-return inline preview budget for a passed check (keep context lean). */
export const PASSED_PREVIEW_MAX_CHARS = 800
/** First-return inline diagnostic preview budget for a failed / timed_out / cancelled check. */
export const FAILED_PREVIEW_MAX_CHARS = 4_000
/** Maximum warning lines surfaced for a passed check. */
export const MAX_WARNING_LINES = 8

export type VerificationCheckStatus =
  "passed" | "failed" | "timed_out" | "cancelled" | "denied" | "invalid" | "not_executed"

export type VerificationConclusion = "passed" | "failed" | "incomplete"

export interface VerificationLogRef {
  path: string
  totalChars: number
  retainedChars: number
  truncated: boolean
}

export interface VerificationCheckResult {
  label: string
  status: VerificationCheckStatus
  elapsedMs: number
  exitCode?: number | null
  reason?: string
  warnings?: string[]
  preview?: string
  outputTruncated?: boolean
  logRef?: VerificationLogRef
}

export interface VerificationBatchSummary {
  total: number
  passed: number
  failed: number
  timed_out: number
  cancelled: number
  denied: number
  invalid: number
  not_executed: number
}

export interface VerificationBatchMeta {
  toolStatus: "ok"
  conclusion: VerificationConclusion
  status: "batch_passed" | "batch_failed" | "incomplete"
  reason: string
  concurrency: number
  summary: VerificationBatchSummary
  pending: string[]
  allDeclaredCommandsExecuted: boolean
  fullTaskValidationCertified: false
}

export const verificationBatchShape = {
  commands: z
    .array(
      z.object({
        label: z.string().min(1).max(200),
        command: z.string().min(1),
        workdir: z.string().optional(),
        timeout_ms: z.number().int().min(1).max(120_000).optional(),
      })
    )
    .min(1)
    .max(4)
    .describe(
      "Up to four explicit validation commands, executed sequentially by default under one shared batch deadline."
    ),
  max_duration_ms: z.number().int().min(1).max(120_000).optional(),
  max_concurrency: z
    .number()
    .int()
    .min(1)
    .max(4)
    .optional()
    .describe(
      "Optional concurrency cap (default 1 = serial). Set 2..4 only for explicitly independent checks that do not contend on shared build caches or output files; every command is still individually authorized."
    ),
  fail_fast: z
    .boolean()
    .optional()
    .describe(
      "Stop dispatching remaining commands and cancel in-flight siblings after the first failed check (default false)."
    ),
}

/** Sentinel error for invalid approval rewrites (distinct from policy/user denial). */
class VerificationInvalidCommandError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "VerificationInvalidCommandError"
  }
}

/** Sentinel error when a queued approval is skipped because the batch already stopped. */
class VerificationBatchStoppedError extends Error {
  constructor() {
    super("Verification batch already stopped")
    this.name = "VerificationBatchStoppedError"
  }
}

function resultText(result: ToolResult): string {
  return result.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("\n")
}

function parseBashLogRef(text: string): VerificationLogRef | null {
  const refLine = leadingRecoverableRef(text)
  if (!refLine) return null
  const complete = refLine.match(
    /^\[full output: (.+?) \((\d+) characters\) — read this file with the read tool for the complete output\]$/
  )
  if (complete) {
    const total = Number(complete[2])
    return {
      path: complete[1]!,
      totalChars: total,
      retainedChars: total,
      truncated: false,
    }
  }
  const retained = refLine.match(
    /^\[full output: (.+?) \(retained first (\d+) of (\d+) characters; \d+ omitted by spill limit\) — read this file with the read tool for the retained output\]$/
  )
  if (retained) {
    return {
      path: retained[1]!,
      retainedChars: Number(retained[2]),
      totalChars: Number(retained[3]),
      truncated: true,
    }
  }
  return null
}

function stripLeadingRefLine(text: string): string {
  const ref = leadingRecoverableRef(text)
  if (!ref) return text
  const nl = text.indexOf("\n")
  return nl < 0 ? "" : text.slice(nl + 1)
}

function extractWarnings(text: string): string[] {
  const warnings: string[] = []
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim()
    if (!line) continue
    if (/\b(warn(?:ing)?|deprecated)\b/i.test(line)) {
      warnings.push(line.length > 200 ? `${line.slice(0, 199)}…` : line)
      if (warnings.length >= MAX_WARNING_LINES) break
    }
  }
  return warnings
}

function extractExitCode(status: VerificationCheckStatus, text: string): number | null {
  if (status === "passed") return 0
  const m = text.match(/\(exit code (-?\d+)\)/)
  return m ? Number(m[1]) : null
}

function tailSlice(text: string, maxChars: number): { preview: string; truncated: boolean } {
  if (text.length <= maxChars) return { preview: text, truncated: false }
  const marker = "… (earlier output omitted; read logRef for full output) …\n"
  const keep = Math.max(0, maxChars - marker.length)
  return { preview: `${marker}${text.slice(-keep)}`, truncated: true }
}

function computeSummary(results: readonly VerificationCheckResult[]): VerificationBatchSummary {
  const summary: VerificationBatchSummary = {
    total: results.length,
    passed: 0,
    failed: 0,
    timed_out: 0,
    cancelled: 0,
    denied: 0,
    invalid: 0,
    not_executed: 0,
  }
  for (const row of results) {
    summary[row.status]++
  }
  return summary
}

function deriveConclusion(summary: VerificationBatchSummary): {
  conclusion: VerificationConclusion
  status: "batch_passed" | "batch_failed" | "incomplete"
} {
  if (summary.total > 0 && summary.passed === summary.total) {
    return { conclusion: "passed", status: "batch_passed" }
  }
  if (
    summary.total > 0 &&
    summary.passed + summary.failed === summary.total &&
    summary.failed > 0
  ) {
    return { conclusion: "failed", status: "batch_failed" }
  }
  return { conclusion: "incomplete", status: "incomplete" }
}

export function createVerificationBatchTool(
  context: CoreFileToolContext & { bashPolicy?: BashPolicy | undefined }
) {
  const spillStore = context.bashSpillStore ?? getOrCreateSessionBashSpillStore(context.sessionId)
  const bash = createBashTool({ ...context, bashSpillStore: spillStore })
  return tool(
    VERIFICATION_BATCH_NAME,
    "Run a small named verification batch in the foreground. Each command retains Bash permissions, sandbox and cancellation. " +
      "Runs serially by default; opt-in `max_concurrency` (2..4) may be used only for independent checks. " +
      "The shared runtime budget bounds the batch; unexecuted commands are returned as pending. " +
      "Split large sweeps into incremental batches and retain every original acceptance check. Batch success does not certify the full task.",
    verificationBatchShape,
    async (input, extra) => {
      const args = z.object(verificationBatchShape).parse(input)
      const budget = context.verificationBudget
      const authorization = context.authorizeVerificationCommand
      const effectiveConcurrency = Math.min(args.max_concurrency ?? 1, args.commands.length)
      const failFast = args.fail_fast === true
      const resultsByIndex: Array<VerificationCheckResult | undefined> = new Array(
        args.commands.length
      )
      const lease = budget?.reserveBatch(args.max_duration_ms)
      let reason = lease ? "batch_complete" : "no_verification_time_available"
      let notExecutedReason = lease ? "stopped_by_earlier_check" : "no_verification_time_available"
      let stopped = false
      const approvedSchema = z.object(bash.inputSchema)
      const callerSignal = extra?.signal
      const deadlineAbort = new AbortController()
      const failFastAbort = new AbortController()
      const signal = callerSignal
        ? AbortSignal.any([callerSignal, deadlineAbort.signal, failFastAbort.signal])
        : AbortSignal.any([deadlineAbort.signal, failFastAbort.signal])
      const timer = lease
        ? setTimeout(
            () => deadlineAbort.abort(new Error("Verification batch deadline elapsed")),
            lease.remainingMs()
          )
        : undefined

      const stopBatch = (
        nextReason: string,
        nextNotExecutedReason: string,
        abortSiblings = false
      ) => {
        if (!stopped) {
          stopped = true
          reason = nextReason
          notExecutedReason = nextNotExecutedReason
        }
        if (abortSiblings && !failFastAbort.signal.aborted) {
          failFastAbort.abort(new Error(nextReason))
        }
      }

      // Serialize per-command authorization even when `max_concurrency > 1` so
      // interactive user approval prompts never race or overlap.
      let approvalChain: Promise<unknown> = Promise.resolve()
      const serializedApproval = (approvalInput: unknown): Promise<unknown> => {
        const run = () =>
          new Promise<unknown>((resolve, reject) => {
            const abort = () => reject(signal.reason ?? new Error("Verification batch interrupted"))
            if (signal.aborted) {
              abort()
              return
            }
            if (stopped) {
              reject(new VerificationBatchStoppedError())
              return
            }
            signal.addEventListener("abort", abort, { once: true })
            Promise.resolve()
              .then(() => authorization!(approvalInput, signal))
              .then(resolve, reject)
              .finally(() => signal.removeEventListener("abort", abort))
          })
        const next = approvalChain.then(run, run)
        approvalChain = next.catch(() => undefined)
        return next
      }

      const executeCommandAt = async (index: number): Promise<void> => {
        const command = args.commands[index]!
        if (stopped) return
        if (callerSignal?.aborted) {
          stopBatch("cancelled", "cancelled")
          return
        }
        if (!lease!.current()) {
          stopBatch("turn_changed", "turn_changed")
          return
        }
        if (deadlineAbort.signal.aborted || lease!.remainingMs() < 1) {
          stopBatch("batch_deadline_elapsed", "batch_deadline_elapsed")
          return
        }

        const started = performance.now()
        try {
          const granted = await serializedApproval({
            command: command.command,
            description: command.label,
            ...(command.workdir ? { workdir: command.workdir } : {}),
            timeout: Math.max(
              1,
              Math.floor(
                Math.min(
                  command.timeout_ms ?? 120_000,
                  context.bashPolicy?.maxTimeoutMs ?? Infinity,
                  lease!.remainingMs()
                )
              )
            ),
          })
          // If an earlier sibling failed/denied/stopped the batch while this
          // item was queued for approval, leave it unexecuted instead of running it.
          if (stopped && !callerSignal?.aborted && !deadlineAbort.signal.aborted) {
            return
          }
          let approved: z.infer<typeof approvedSchema>
          try {
            approved = approvedSchema.parse(granted)
          } catch (parseErr) {
            throw new VerificationInvalidCommandError(
              parseErr instanceof Error ? parseErr.message : String(parseErr)
            )
          }
          if (approved.run_in_background || approved.detach) {
            throw new VerificationInvalidCommandError(
              "Verification batches cannot run in background or detach"
            )
          }
          if (approved.command !== command.command || approved.workdir !== command.workdir) {
            throw new VerificationInvalidCommandError(
              "Changed commands or working directories require a new verification batch"
            )
          }
          if (callerSignal?.aborted) {
            resultsByIndex[index] = {
              label: command.label,
              status: "cancelled",
              elapsedMs: performance.now() - started,
              reason: "cancelled_during_approval",
            }
            stopBatch("cancelled", "cancelled")
            return
          }
          if (!lease!.current()) {
            resultsByIndex[index] = {
              label: command.label,
              status: "cancelled",
              elapsedMs: performance.now() - started,
              reason: "turn_changed_during_approval",
            }
            stopBatch("turn_changed", "turn_changed")
            return
          }
          if (deadlineAbort.signal.aborted || lease!.remainingMs() < 1) {
            resultsByIndex[index] = {
              label: command.label,
              status: "timed_out",
              elapsedMs: performance.now() - started,
              reason: "budget_elapsed_during_approval",
            }
            stopBatch("budget_elapsed_during_approval", "budget_elapsed_during_approval")
            return
          }
          assertToolCallWithinRoots(context.builtinProcessSandbox, "bash", approved, context.cwd)
          context.beforeVerificationCommand?.()

          const rawResult = await bash.handler(
            {
              command: approved.command,
              ...(approved.description ? { description: approved.description } : {}),
              ...(approved.workdir ? { workdir: approved.workdir } : {}),
              timeout: Math.max(
                1,
                Math.floor(
                  Math.min(
                    approved.timeout ?? 120_000,
                    command.timeout_ms ?? 120_000,
                    lease!.remainingMs()
                  )
                )
              ),
              run_in_background: false,
              detach: false,
            },
            { ...extra, signal }
          )
          const elapsedMs = performance.now() - started
          const failureKind = rawResult._meta?.["cognia/failure"]?.kind
          let status: VerificationCheckStatus
          let itemReason: string | undefined
          if (!rawResult.isError) {
            status = "passed"
          } else if (
            failureKind === "timeout" ||
            (deadlineAbort.signal.aborted && !callerSignal?.aborted)
          ) {
            status = "timed_out"
            itemReason = deadlineAbort.signal.aborted
              ? "batch_deadline_elapsed"
              : "command_timed_out"
          } else if (
            callerSignal?.aborted ||
            failFastAbort.signal.aborted ||
            failureKind === "aborted"
          ) {
            status = "cancelled"
            itemReason = failFastAbort.signal.aborted ? "cancelled_by_fail_fast" : "cancelled"
          } else {
            status = "failed"
            itemReason = failureKind ?? "execution-failed"
          }

          const rawText = resultText(rawResult)
          let logRef = parseBashLogRef(rawText) ?? undefined
          const bodyWithoutRef = stripLeadingRefLine(rawText)
          const previewLimit =
            status === "passed" ? PASSED_PREVIEW_MAX_CHARS : FAILED_PREVIEW_MAX_CHARS
          const warnings = status === "passed" ? extractWarnings(bodyWithoutRef) : []

          // If the output exceeds the per-status first-return budget and bash
          // did not already spill it, spill it now into the session store so
          // the model gets a compact summary + session-authorized logRef.
          if (!logRef && bodyWithoutRef.length > previewLimit) {
            const spilled = await spillStore.writeSpillText(bodyWithoutRef, "cognia-bash-verify")
            if (spilled?.ok) {
              logRef = {
                path: spilled.path,
                totalChars: spilled.totalChars,
                retainedChars: spilled.retainedChars,
                truncated: spilled.truncated,
              }
            }
          }

          const { preview, truncated: outputTruncated } = tailSlice(bodyWithoutRef, previewLimit)
          const exitCode = extractExitCode(status, bodyWithoutRef)
          resultsByIndex[index] = {
            label: command.label,
            status,
            elapsedMs,
            exitCode,
            ...(itemReason ? { reason: itemReason } : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
            preview,
            ...(outputTruncated || logRef ? { outputTruncated: true } : {}),
            ...(logRef ? { logRef } : {}),
          }

          if (status === "timed_out" && deadlineAbort.signal.aborted) {
            stopBatch("batch_deadline_elapsed", "batch_deadline_elapsed")
          } else if (status === "cancelled" && callerSignal?.aborted) {
            stopBatch("cancelled", "cancelled")
          } else if (status === "failed" && failFast) {
            stopBatch("fail_fast", "stopped_by_fail_fast", true)
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const elapsedMs = performance.now() - started
          if (callerSignal?.aborted) {
            resultsByIndex[index] = {
              label: command.label,
              status: "cancelled",
              elapsedMs,
              reason: message,
            }
            stopBatch("cancelled", "cancelled")
          } else if (deadlineAbort.signal.aborted) {
            resultsByIndex[index] = {
              label: command.label,
              status: "timed_out",
              elapsedMs,
              reason: message,
            }
            stopBatch("batch_deadline_elapsed", "batch_deadline_elapsed")
          } else if (
            error instanceof VerificationBatchStoppedError ||
            failFastAbort.signal.aborted
          ) {
            // Left undefined so it becomes `not_executed` with the batch stop reason.
            return
          } else if (error instanceof VerificationInvalidCommandError) {
            resultsByIndex[index] = {
              label: command.label,
              status: "invalid",
              elapsedMs,
              reason: message,
            }
            stopBatch("command_invalid", "stopped_after_invalid_command")
          } else {
            resultsByIndex[index] = {
              label: command.label,
              status: "denied",
              elapsedMs,
              reason: message,
            }
            stopBatch("command_denied", "stopped_after_denied_command")
          }
        }
      }

      try {
        if (!authorization) {
          reason = "command_authorization_unavailable"
          notExecutedReason = "command_authorization_unavailable"
        } else if (lease) {
          if (effectiveConcurrency <= 1) {
            for (let i = 0; i < args.commands.length; i++) {
              if (stopped) break
              await executeCommandAt(i)
            }
          } else {
            let nextIndex = 0
            const worker = async () => {
              while (!stopped) {
                const idx = nextIndex++
                if (idx >= args.commands.length) break
                await executeCommandAt(idx)
              }
            }
            await Promise.all(Array.from({ length: effectiveConcurrency }, () => worker()))
          }
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        lease?.finish()
      }

      // Assemble deterministic ordered results; any command that never started
      // is explicitly recorded as `not_executed` and listed in `pending`.
      const results: VerificationCheckResult[] = args.commands.map((command, index) => {
        return (
          resultsByIndex[index] ?? {
            label: command.label,
            status: "not_executed",
            elapsedMs: 0,
            reason: notExecutedReason,
          }
        )
      })

      const summary = computeSummary(results)
      const { conclusion, status } = deriveConclusion(summary)
      const pending = results.filter((row) => row.status === "not_executed").map((row) => row.label)
      const allDeclaredCommandsExecuted =
        summary.total > 0 && summary.passed + summary.failed === summary.total

      const verificationMeta: VerificationBatchMeta = {
        toolStatus: "ok",
        conclusion,
        status,
        reason,
        concurrency: effectiveConcurrency,
        summary,
        pending,
        allDeclaredCommandsExecuted,
        fullTaskValidationCertified: false,
      }

      return toolText(
        // Report whole milliseconds. Monotonic sub-ms tails can resemble
        // personal identifiers in serialized text. Keep lease arithmetic exact.
        JSON.stringify(
          {
            kind: "verification_batch",
            ...verificationMeta,
            results,
            budget: budget?.snapshot() ?? null,
          },
          (key, value) =>
            typeof value === "number" && key.endsWith("Ms") ? Math.round(value) : value
        ),
        { meta: { "cognia/verification": verificationMeta } }
      )
    },
    { searchHint: "verification validation tests checks batches deadline budget concurrency" }
  )
}
