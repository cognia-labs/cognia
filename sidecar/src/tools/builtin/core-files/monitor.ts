// `Monitor` — block until a condition holds, without burning a turn polling.
//
// Before this the only way to wait was `bash_output({ wait_ms })`, capped at
// 30s and only able to wait on ONE background shell producing any output at
// all. Anything longer, or conditioned on something other than raw bytes, cost
// a full model round-trip per poll.
//
// Two modes, one tool. Short waits block and answer inline. Past
// `BLOCKING_THRESHOLD_MS` the tool stops blocking and hands back a monitorId:
// the watch is durable on the host and survives a restart, and when it settles
// its outcome is delivered into the conversation (ADR-0249) — the same path a
// background shell's end takes. An outcome a blocking call already returned
// inline is not delivered a second time: the call tells the host that it got
// it. Without that word the host delivers it after all. The model does not
// choose the mode — it states how long it is willing to wait and the tool
// degrades on its own, so a bad guess costs neither a stalled turn nor a wasted
// round-trip.

import { z } from "zod"

import { tool, type ToolArgs, type ToolHandlerExtra } from "../../kernel/define.ts"
import { resolveToolPath } from "../../../platform/fs/paths.ts"
import { toolError, toolText } from "../../kernel/result.ts"
import { resolveShellInvocation } from "./bash.ts"
import { HOST_RPC_TIMEOUT_MARGIN_MS } from "../../../platform/host-rpc.ts"
import type { CoreFileToolContext } from "./context.ts"

/** Past this, stop blocking and leave a durable watch to read back later. */
export const BLOCKING_THRESHOLD_MS = 5 * 60_000

/**
 * How a background watch's outcome reaches the session when it fires: it is
 * delivered into the conversation that registered it (ADR-0249). The host
 * emits `jobs://monitor-fired` with the monitor's delivery contract, and every
 * shell's consumer (desktop chat, headless Node backend) settles it into that
 * session. A tool session with no conversation registers no contract, and
 * then its outcome is only read with `monitor_list`.
 */
export const MONITOR_FIRE_DELIVERY = "session" as const

/** Longest a single `monitors.wait` round-trip blocks host-side. */
const WAIT_CHUNK_MS = 30_000

/** Hard ceiling on a caller's stated patience (24h — the detached-job TTL). */
export const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000

export const monitorShape = {
  condition: z
    .enum(["job_exit", "job_output", "shell", "upstream"])
    .describe(
      "What to wait for. job_exit: a background shell finishes. job_output: a background shell's output matches a pattern (use this for readiness lines like 'listening on'). shell: a command exits 0 (the general case — port checks, file existence, a passing test run). upstream: a background subagent or scheduled task completes."
    ),
  shellId: z.string().optional().describe("Background shell id, for job_exit and job_output."),
  pattern: z
    .string()
    .optional()
    .describe("Regular expression to match against the shell's output, for job_output."),
  command: z
    .string()
    .optional()
    .describe(
      "Predicate command line, for the shell condition. It is re-run on an interval until it exits 0; keep it cheap and side-effect free."
    ),
  cwd: z
    .string()
    .optional()
    .describe(
      "Working directory for the shell predicate, relative to the session workspace by default."
    ),
  interval_ms: z
    .number()
    .int()
    .min(2_000)
    .max(60_000)
    .optional()
    .describe(
      "Initial polling interval for the shell predicate (minimum 2000). Backs off exponentially toward 60000 while the predicate keeps failing."
    ),
  source: z
    .string()
    .optional()
    .describe('Upstream kind, for the upstream condition: "subagent" or "scheduledTask".'),
  id: z.string().optional().describe("Upstream run or task id, for the upstream condition."),
  timeout_ms: z
    .number()
    .int()
    .min(1_000)
    .max(MAX_TIMEOUT_MS)
    .optional()
    .describe(
      `How long you are willing to wait in total (default ${BLOCKING_THRESHOLD_MS}). Up to ${BLOCKING_THRESHOLD_MS} ms this call blocks and returns the outcome; beyond that it returns a monitorId and the watch keeps running in the background; the tool description says how its outcome reaches you.`
    ),
  label: z.string().optional().describe("Short human-readable label shown in the Job Center."),
}

type MonitorArgs = ToolArgs<typeof monitorShape>

/** The host's tagged condition union, as `monitors.register` takes it. */
export type MonitorCondition =
  | { kind: "jobExit"; jobId: string }
  | { kind: "jobOutput"; jobId: string; pattern: string }
  | {
      kind: "shellPredicate"
      command: string
      program: string
      args: string[]
      cwd: string
      env: NodeJS.ProcessEnv
      intervalMs?: number
    }
  | { kind: "upstream"; source: string; id: string }

/** A monitor as the host reports it. */
interface MonitorRecord {
  id: string
  status: string
  detail?: string | null | undefined
}

const errorText = (err: unknown) => String((err as { message?: unknown } | null)?.message ?? err)

/**
 * Translate the flat tool arguments into the host's tagged condition union.
 * Pure and exported so the argument contract is testable without a host.
 */
export function buildCondition(
  args: Omit<MonitorArgs, "timeout_ms" | "label">,
  {
    resolveShell = resolveShellInvocation,
    cwd,
    builtinProcessSandbox,
  }: {
    cwd?: string | undefined
    builtinProcessSandbox?: CoreFileToolContext["builtinProcessSandbox"]
    resolveShell?: (command: string) => {
      shell: string
      shellArgs: string[]
      env: NodeJS.ProcessEnv
    }
  } = {}
): { ok: true; condition: MonitorCondition } | { ok: false; error: string } {
  switch (args.condition) {
    case "job_exit":
      if (!args.shellId) return { ok: false, error: "job_exit requires shellId" }
      return { ok: true, condition: { kind: "jobExit", jobId: args.shellId } }
    case "job_output": {
      if (!args.shellId) return { ok: false, error: "job_output requires shellId" }
      if (!args.pattern) return { ok: false, error: "job_output requires pattern" }
      try {
        new RegExp(args.pattern)
      } catch (err) {
        // Reject here rather than registering a watch that can never match.
        return { ok: false, error: `invalid pattern: ${errorText(err)}` }
      }
      return {
        ok: true,
        condition: { kind: "jobOutput", jobId: args.shellId, pattern: args.pattern },
      }
    }
    case "shell": {
      if (!args.command) return { ok: false, error: "shell requires command" }
      if (builtinProcessSandbox) {
        return {
          ok: false,
          error:
            "shell monitor predicates are blocked in sandboxed sessions because host monitor watches cannot inherit OS process confinement (SC06)",
        }
      }
      const { shell, shellArgs, env } = resolveShell(args.command)
      // Scrub secret-shaped host env vars before sending the predicate env to
      // the host monitor daemon (SC06).
      const safeEnv: Record<string, string> = {}
      for (const [k, v] of Object.entries(env)) {
        if (
          v !== undefined &&
          !/(key|secret|token|password|credential|passwd|database_url|_auth|_cookie|_dsn|bearer|oauth|jwt)/i.test(
            k
          )
        ) {
          safeEnv[k] = v
        }
      }
      return {
        ok: true,
        condition: {
          kind: "shellPredicate",
          command: args.command,
          program: shell,
          args: shellArgs,
          cwd: resolveToolPath(cwd, args.cwd ?? "."),
          env: safeEnv,
          ...(args.interval_ms ? { intervalMs: args.interval_ms } : {}),
        },
      }
    }
    case "upstream":
      if (!args.source) return { ok: false, error: "upstream requires source" }
      if (!args.id) return { ok: false, error: "upstream requires id" }
      return { ok: true, condition: { kind: "upstream", source: args.source, id: args.id } }
    default:
      return { ok: false, error: `unknown condition: ${String(args.condition)}` }
  }
}

/** Render a settled monitor for the model. */
export function describeOutcome(record: Pick<MonitorRecord, "status" | "detail">): string {
  const detail = record.detail ? ` — ${record.detail}` : ""
  switch (record.status) {
    case "fired":
      return `condition met${detail}`
    case "unsatisfiable":
      return `condition can no longer be met${detail}`
    case "cancelled":
      return `monitor cancelled${detail}`
    case "expired":
      return `monitor expired${detail}`
    default:
      return `monitor is still waiting${detail}`
  }
}

/** Unconfirmed, the outcome comes again later. That is better than never. */
async function confirmAnswer(
  hostRpc: NonNullable<CoreFileToolContext["hostRpc"]>,
  monitorId: string
): Promise<void> {
  try {
    await hostRpc.call("monitors.confirm", { monitorId }, { timeoutMs: HOST_RPC_TIMEOUT_MARGIN_MS })
  } catch {
    // The host delivers it into the conversation once it has waited for this.
  }
}

/** `blockingThresholdMs` and `waitChunkMs` are shortened by tests. */
export function createMonitorTool({
  hostRpc,
  sessionId,
  cwd,
  processSignal,
  delivery,
  builtinProcessSandbox,
  blockingThresholdMs = BLOCKING_THRESHOLD_MS,
  waitChunkMs = WAIT_CHUNK_MS,
}: CoreFileToolContext & { blockingThresholdMs?: number; waitChunkMs?: number }) {
  async function execMonitor(args: MonitorArgs, extra?: ToolHandlerExtra) {
    if (!hostRpc) {
      return toolError("monitors are not available in this session")
    }
    const signal =
      processSignal && extra?.signal
        ? AbortSignal.any([processSignal, extra.signal])
        : (processSignal ?? extra?.signal)
    if (signal?.aborted)
      return toolError("Monitor interrupted before registration", "Monitor", {
        kind: "aborted",
        effects: "none",
      })
    const built = buildCondition(args, { cwd, builtinProcessSandbox })
    if (!built.ok) return toolError(built.error)

    const budget = Math.min(args.timeout_ms ?? BLOCKING_THRESHOLD_MS, MAX_TIMEOUT_MS)
    const willBlock = Math.min(budget, blockingThresholdMs)
    const owner = { kind: "session", sessionId }

    let record: MonitorRecord
    try {
      record = (await hostRpc.call("monitors.register", {
        condition: built.condition,
        owner,
        // The deadline covers the caller's FULL patience, not just the part we
        // block for — otherwise a degraded watch would expire early.
        expiresAtMs: Date.now() + budget,
        label: args.label ?? null,
        // The conversation its outcome reports into when it settles after
        // this call stops blocking (ADR-0249).
        ...(delivery
          ? {
              delivery: {
                sessionId: delivery.sessionId,
                ...(delivery.runId ? { runId: delivery.runId } : {}),
              },
            }
          : {}),
      })) as MonitorRecord
    } catch (err) {
      return toolError(errorText(err), "Monitor")
    }

    // Until we have returned the handle the caller owns an inline watch.
    // Cancelling it also wakes the host's outstanding wait. Once handed off,
    // a durable watch is independent of the original call's abort signal.
    let interrupt!: () => void
    const interrupted = new Promise<null>((resolve) => {
      interrupt = () => resolve(null)
    })
    const deadline = Date.now() + willBlock
    signal?.addEventListener("abort", interrupt, { once: true })
    try {
      while (!signal?.aborted && Date.now() < deadline) {
        const remaining = Math.max(0, Math.min(waitChunkMs, deadline - Date.now()))
        const next = await Promise.race([
          hostRpc.call(
            "monitors.wait",
            { monitorId: record.id, waitMs: remaining, inline: true },
            { timeoutMs: remaining + HOST_RPC_TIMEOUT_MARGIN_MS }
          ) as Promise<MonitorRecord>,
          interrupted,
        ])
        if (!next) break
        record = next
        if (!signal?.aborted && record.status !== "waiting") {
          if (delivery) await confirmAnswer(hostRpc, record.id)
          return toolText(`${describeOutcome(record)} (monitor ${record.id})`)
        }
      }
    } catch (err) {
      if (!signal?.aborted) return toolError(errorText(err), "Monitor")
    } finally {
      signal?.removeEventListener("abort", interrupt)
    }
    if (signal?.aborted) {
      let outcome: string
      try {
        const stopped = (await hostRpc.call(
          "monitors.cancel",
          { monitorId: record.id, requester: owner },
          { timeoutMs: HOST_RPC_TIMEOUT_MARGIN_MS }
        )) as MonitorRecord
        outcome = describeOutcome(stopped)
      } catch (err) {
        outcome = `stop unconfirmed: ${errorText(err)}. Check monitor_list.`
      }
      return toolError(`Wait interrupted (monitor ${record.id}): ${outcome}`, "Monitor", {
        kind: "aborted",
        effects: "unknown",
      })
    }

    // Degraded to an async watch. Say so explicitly, and name the escape hatch
    // — a silent "still waiting" reads like a failure.
    const later = delivery
      ? "Its outcome will be delivered into this conversation when it settles: carry on with other work. monitor_list shows it sooner."
      : "Nothing will interrupt you when it fires: carry on with other work and check its outcome with monitor_list."
    return toolText(
      `Still waiting after ${Math.round(willBlock / 1000)}s, so this is now a background watch (monitor ${record.id}, waiting for ${describeCondition(args)}). ` +
        `${later} Stop it with monitor_cancel({ monitorId: "${record.id}" }).`
    )
  }

  return tool(
    "Monitor",
    "Wait until a condition holds: a background shell exits, its output matches a pattern, a predicate command exits 0, or an upstream subagent/scheduled task completes. Blocks and answers inline for short waits; past a few minutes it converts to a background watch that keeps running on the host, and " +
      (delivery
        ? "its outcome is delivered into this conversation when it settles (monitor_list shows it sooner)."
        : "you read its outcome later with monitor_list."),
    monitorShape,
    execMonitor
  )
}

function describeCondition(args: MonitorArgs): string {
  switch (args.condition) {
    case "job_exit":
      return `shell ${args.shellId} to exit`
    case "job_output":
      return `shell ${args.shellId} output to match /${args.pattern}/`
    case "shell":
      return `\`${args.command}\` to exit 0`
    case "upstream":
      return `${args.source} ${args.id} to complete`
    default:
      return "the condition"
  }
}

export function createMonitorCancelTool({ hostRpc, sessionId }: CoreFileToolContext) {
  async function execCancel(args: { monitorId: string }) {
    if (!hostRpc) return toolError("monitors are not available in this session")
    try {
      const record = (await hostRpc.call("monitors.cancel", {
        monitorId: args.monitorId,
        requester: { kind: "session", sessionId },
      })) as MonitorRecord
      return toolText(`monitor ${record.id} is now ${record.status}`)
    } catch (err) {
      return toolError(errorText(err), "monitor_cancel")
    }
  }

  return tool(
    "monitor_cancel",
    "Stop a background watch started by Monitor. Idempotent.",
    { monitorId: z.string().min(1).describe("The monitorId returned by Monitor.") },
    execCancel
  )
}

export function createMonitorListTool({ hostRpc, sessionId }: CoreFileToolContext) {
  async function execList() {
    if (!hostRpc) return toolError("monitors are not available in this session")
    try {
      const { monitors } = (await hostRpc.call("monitors.list", {
        owner: { kind: "session", sessionId },
      })) as { monitors?: unknown[] | null }
      return toolText(JSON.stringify({ monitors: monitors ?? [] }, null, 2))
    } catch (err) {
      return toolError(errorText(err), "monitor_list")
    }
  }

  return tool(
    "monitor_list",
    "List this session's monitors with their status and outcome: background watches still waiting, and the ones that have fired, expired or been cancelled.",
    {},
    execList
  )
}

export const MONITOR_TOOL_NAMES = Object.freeze(["Monitor", "monitor_cancel", "monitor_list"])

/** Build all three monitor tools in the fixed registration order. */
export function createMonitorTools(ctx: Parameters<typeof createMonitorTool>[0] = {}) {
  return [createMonitorTool(ctx), createMonitorCancelTool(ctx), createMonitorListTool(ctx)]
}
