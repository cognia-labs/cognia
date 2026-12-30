/**
 * Workflow executors for the persistent terminal-session nodes:
 *
 *   action.terminal.session.open   — open a session, output { sessionId }
 *   action.terminal.session.run    — run one command in it, wait for the
 *                                    OSC 633 command end, output
 *                                    { exitCode, output, durationMs }
 *   action.terminal.session.close  — close it early (otherwise the
 *                                    orchestrator's run-resource cleanup
 *                                    closes leftovers when the run ends)
 *
 * Two modes, chosen at `open`:
 *   * dock (default)        — a visible dock tab via the same consent
 *     gate as `action.system.terminal` (`runTerminalDockAction`).
 *   * unattended: true      — a private headless PTY (Rust backend);
 *     every `run` is gated through the `runHeadlessExec` policy layer
 *     (classifyCommand verdict + ask-policy), no human consent.
 *
 * Sessions are registered per run (`headless-session-registry`), and this
 * family registers their release with the workflow engine when it loads, so
 * the orchestrator deterministically closes whatever a run leaves open.
 */

import { registerNodeExecutor } from "@/lib/workflow/nodes/registry"
import { registerRunResourceReleaser } from "@/lib/workflow/runtime/run-resources"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"
import type { RunSessionMode } from "@/lib/terminal/headless-session-registry"

interface OpenParams {
  cwd?: string
  shell?: string
  projectId?: string
  unattended?: boolean
}

interface RunParams {
  sessionId?: string
  command?: string
  args?: string[]
  timeoutSec?: number
  onFailure?: "throw" | "branch"
  onAskVerdict?: "fail" | "consent" | "run"
}

interface CloseParams {
  sessionId?: string
}

registerNodeExecutor({
  kind: "action.terminal.session.open",
  typeVersion: 1,
  retryable: false,
  execute: async (ctx: StepExecutionContext) => {
    const params = ctx.params as OpenParams
    const unattended = params.unattended === true
    const { beginRunSessionOpen, finishRunSessionOpen, abandonRunSessionOpen, closeRunSession } =
      await import("@/lib/terminal/headless-session-registry")
    throwIfAborted(ctx.signal)

    // The spawn below awaits a backend, and the run can be cancelled — and its
    // resources released — before it returns. The open token lets a late
    // success see that, and this executor then closes what it was handed
    // rather than leaving a PTY no run owns.
    const open = beginRunSessionOpen(ctx.runId)
    const adopt = async (sessionId: string, mode: RunSessionMode): Promise<void> => {
      const adopted = finishRunSessionOpen(open, sessionId, mode, {
        executionRunId: `execution:workflow:${ctx.runId}`,
      })
      if (!ctx.signal.aborted && adopted) return
      abandonRunSessionOpen(open)
      try {
        await closeRunSession(sessionId, mode)
      } catch {
        // Best effort, like the run's own cleanup: the cancellation is the
        // result to report.
      }
      throw abortError("action.terminal.session.open: the run ended before the session opened")
    }

    try {
      if (unattended) {
        const { useSettingsStore } = await import("@/stores/settings")
        if (useSettingsStore.getState().settings?.terminal?.allowUnattendedExecution !== true) {
          throw nonRetryable(
            "action.terminal.session.open: unattended terminal execution is disabled " +
              "(settings.terminal.allowUnattendedExecution)"
          )
        }
        const { isTauri } = await import("@/lib/tauri")
        if (!isTauri()) {
          throw nonRetryable(
            "action.terminal.session.open: unattended sessions require the desktop app"
          )
        }
        const { invoke } = await import("@tauri-apps/api/core")
        // ADR-0028 — honor the global sandbox toggle so an
        // unattended workflow shell is confined just like the dock terminal.
        const sandboxed = useSettingsStore.getState().settings?.terminal?.sandboxed ?? false
        throwIfAborted(ctx.signal)
        const spawned = (await invoke("terminal_headless_spawn", {
          cwd: params.cwd,
          shell: params.shell,
          sandboxed,
        })) as { sessionId: string; shell: string }
        await adopt(spawned.sessionId, "headless")
        return {
          output: { sessionId: spawned.sessionId, shell: spawned.shell, mode: "headless" },
          decision: "success",
        }
      }

      const { runTerminalDockAction } = await import("@/lib/terminal/dock-tool-handler")
      const result = await runTerminalDockAction({
        signal: ctx.signal,
        chatSessionId: ctx.runId,
        credentialContext: { executionRunId: `execution:workflow:${ctx.runId}` },
        action: "spawn",
        args: {
          cwd: params.cwd,
          shell: params.shell,
          projectId: params.projectId,
        },
      })
      if (!result.ok) {
        throw nonRetryable(`action.terminal.session.open: ${result.reason}`)
      }
      if ("records" in result) {
        throw nonRetryable("action.terminal.session.open: unexpected dock result shape")
      }
      await adopt(result.sessionId, "dock")
      return {
        output: { sessionId: result.sessionId, mode: "dock" },
        decision: "success",
      }
    } finally {
      // Idempotent: a finished or adopted open has already left the pending set.
      abandonRunSessionOpen(open)
    }
  },
})

registerNodeExecutor({
  kind: "action.terminal.session.run",
  typeVersion: 1,
  retryable: false,
  execute: async (ctx: StepExecutionContext) => {
    const params = ctx.params as RunParams
    const sessionId = (params.sessionId ?? "").trim()
    const command = (params.command ?? "").trim()
    if (!sessionId) {
      throw nonRetryable("action.terminal.session.run requires 'sessionId'")
    }
    if (!command) {
      throw nonRetryable("action.terminal.session.run requires a non-empty 'command'")
    }
    const composed =
      Array.isArray(params.args) && params.args.length > 0
        ? `${command} ${params.args.join(" ")}`
        : command
    const timeoutSec = clampTimeout(params.timeoutSec)

    const { listRunSessions } = await import("@/lib/terminal/headless-session-registry")
    const entry = listRunSessions(ctx.runId).find((e) => e.sessionId === sessionId)
    if (!entry) {
      throw nonRetryable(
        `action.terminal.session.run: session ${sessionId} was not opened by this run`
      )
    }

    let exitCode: number | null
    let output: string
    let outputTruncated: boolean | undefined
    let durationMs = 0
    let timedOut = false

    if (entry.mode === "headless") {
      const { runHeadlessExec } = await import("@/lib/terminal/headless-exec")
      const result = await runHeadlessExec({
        signal: ctx.signal,
        command: composed,
        sessionId,
        timeoutMs: timeoutSec ? timeoutSec * 1000 : undefined,
        onAskVerdict: params.onAskVerdict,
        chatSessionId: ctx.runId,
        credentialContext: { executionRunId: `execution:workflow:${ctx.runId}` },
        runId: ctx.runId,
        source: "workflow",
      })
      if (!result.ok) {
        throw nonRetryable(`action.terminal.session.run: ${result.reason}`)
      }
      exitCode = result.exitCode
      output = result.output
      outputTruncated = result.outputTruncated
      durationMs = result.durationMs
      timedOut = result.timedOut
    } else {
      const { runTerminalDockAction } = await import("@/lib/terminal/dock-tool-handler")
      const result = await runTerminalDockAction({
        signal: ctx.signal,
        chatSessionId: ctx.runId,
        credentialContext: { executionRunId: `execution:workflow:${ctx.runId}` },
        action: "write",
        args: { tabId: sessionId, command: composed, timeoutSec },
      })
      if (!result.ok) {
        throw nonRetryable(`action.terminal.session.run: ${result.reason}`)
      }
      if ("records" in result) {
        throw nonRetryable("action.terminal.session.run: unexpected dock result shape")
      }
      exitCode = result.exitCode ?? null
      output = result.output ?? ""
      outputTruncated = result.outputTruncated
    }

    const success = !timedOut && exitCode === 0
    const decision = success ? "success" : "failure"
    if (!success && (params.onFailure ?? "throw") === "throw") {
      throw nonRetryable(
        timedOut
          ? "action.terminal.session.run: command timed out"
          : `action.terminal.session.run: command exited with code ${exitCode ?? "null"}`
      )
    }
    return {
      output: {
        exitCode,
        output,
        outputTruncated,
        sessionId,
        command: composed,
        durationMs,
        timedOut,
      },
      decision,
      logs: [
        {
          level: success ? ("info" as const) : ("warn" as const),
          message: success
            ? `terminal command succeeded (exit ${exitCode})`
            : timedOut
              ? "terminal command timed out"
              : `terminal command failed (exit ${exitCode ?? "null"})`,
        },
      ],
    }
  },
})

registerNodeExecutor({
  kind: "action.terminal.session.close",
  typeVersion: 1,
  retryable: false,
  execute: async (ctx: StepExecutionContext) => {
    const params = ctx.params as CloseParams
    const sessionId = (params.sessionId ?? "").trim()
    if (!sessionId) {
      throw nonRetryable("action.terminal.session.close requires 'sessionId'")
    }
    const { listRunSessions, deregisterRunSession } =
      await import("@/lib/terminal/headless-session-registry")
    const entry = listRunSessions(ctx.runId).find((e) => e.sessionId === sessionId)
    if (!entry) {
      // Closing an unknown / already-closed session is a no-op, not an
      // error — the orchestrator cleanup may have raced an explicit close.
      return { output: { sessionId, closed: false }, decision: "success" }
    }

    const { closeRunSession } = await import("@/lib/terminal/headless-session-registry")
    await closeRunSession(sessionId, entry.mode)
    deregisterRunSession(ctx.runId, sessionId)
    return { output: { sessionId, closed: true }, decision: "success" }
  },
})

function clampTimeout(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined
  if (value < 5) return 5
  if (value > 600) return 600
  return Math.floor(value)
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError("action.terminal.session.open: the run was cancelled")
}

function abortError(message: string): Error {
  const err = new Error(message) as Error & { retryable?: boolean }
  err.name = "AbortError"
  err.retryable = false
  return err
}

function nonRetryable(message: string): Error {
  const err = new Error(message) as Error & { retryable?: boolean }
  err.retryable = false
  return err
}

registerRunResourceReleaser("terminal-sessions", async (runId) => {
  const { closeRunSessions } = await import("@/lib/terminal/headless-session-registry")
  await closeRunSessions(runId)
})
