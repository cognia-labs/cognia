"use client"

/**
 * Policy entry point for *unattended* terminal execution — the shared
 * seam workflow terminal nodes (and, later, agent tools) call to run a
 * shell command headlessly: no visible dock tab, no per-command human
 * consent. The `classifyCommand` safety verdict replaces the human gate:
 *
 *   1. `settings.terminal.allowUnattendedExecution` is the master switch
 *      — off (the default) fails closed.
 *   2. `deny` verdicts never run, regardless of any policy.
 *   3. `allow` verdicts run on the active host execution backend: the
 *      desktop `terminal_headless_exec` / `terminal_headless_run` commands
 *      when this shell owns a PTY, otherwise the routed `terminal_exec` RPC —
 *      which covers the headless Node backend, a browser paired to a cognia-server,
 *      and the Capacitor shell alike.
 *   4. `ask` verdicts follow the effective ask-policy
 *      (`input.onAskVerdict` → `settings.terminal.unattendedAskPolicy` →
 *      `"fail"`): fail the step, fall back to the visible-dock consent
 *      path, or run anyway (explicit trust-my-workflow opt-in).
 *
 * Every executed AND every blocked unattended command lands in the
 * durable `unattendedExecAudit` table.
 */

import { runPersonalEgressOperation } from "@/lib/execution/personal-egress"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { classifyCommand } from "@cognia/plugin-contract/lib/claude/permissions/command-safety"
import { useSettingsStore } from "@/stores/settings"

import { selectTerminalTransportChain } from "./pick-transport"

export type UnattendedAskPolicy = "fail" | "consent" | "run"

export interface HeadlessExecInput {
  credentialContext?: PersonalCredentialContext
  signal?: AbortSignal
  command: string
  cwd?: string
  shell?: string
  env?: Record<string, string>
  timeoutMs?: number
  /** Per-call override of `settings.terminal.unattendedAskPolicy`. */
  onAskVerdict?: UnattendedAskPolicy
  /** Required for the `consent` fallback (scopes the dock trust grant). */
  chatSessionId?: string
  /** Run inside an existing persistent headless session. */
  sessionId?: string
  /** Audit context. */
  runId?: string
  source?: "workflow" | "agent"
}

export type HeadlessExecOutcome =
  | {
      ok: true
      exitCode: number | null
      output: string
      outputTruncated?: boolean
      durationMs: number
      timedOut: boolean
      /** The classifier verdict the command ran under. */
      verdict: "allow" | "ask"
      /** True when the `consent` policy routed through the visible dock. */
      viaConsent?: boolean
    }
  | { ok: false; reason: string; verdict?: "allow" | "ask" | "deny" }

interface RustHeadlessResult {
  pendingSessionId?: string
  error?: string
  output: string
  exitCode: number | null
  timedOut: boolean
  durationMs: number
}

interface ServerExecResult {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
}

function readTerminalSettings() {
  return useSettingsStore.getState().settings?.terminal
}

/** Fire-and-forget audit append — auditing must never fail the run. */
function audit(row: {
  command: string
  verdict: "allow" | "ask" | "deny"
  reason: string
  blocked: boolean
  source: "workflow" | "agent"
  runId?: string
  exitCode?: number | null
  durationMs?: number
}): void {
  void (async () => {
    const { appendUnattendedExecAudit } = await import("@/lib/db/terminal-audit")
    await appendUnattendedExecAudit(row)
  })().catch(() => {})
}

/** Run one command line under the unattended-execution policy. */
export async function runHeadlessExec(input: HeadlessExecInput): Promise<HeadlessExecOutcome> {
  input.signal?.throwIfAborted()
  const command = input.command?.trim()
  if (!command) {
    return { ok: false, reason: "command is required" }
  }
  const source = input.source ?? "workflow"
  const terminal = readTerminalSettings()

  // 1. Master switch — fail closed.
  if (terminal?.allowUnattendedExecution !== true) {
    return {
      ok: false,
      reason:
        "unattended terminal execution is disabled (settings.terminal.allowUnattendedExecution)",
    }
  }

  // 2-4. Safety classifier replaces the human gate. `input.cwd` anchors `cd`
  // chains so `cd / && rm -rf ./etc` resolves `./etc` against `/`.
  const classified = classifyCommand(command, { cwd: input.cwd })
  if (classified.verdict === "deny") {
    audit({
      command,
      verdict: "deny",
      reason: classified.reason,
      blocked: true,
      source,
      runId: input.runId,
    })
    return {
      ok: false,
      reason: `blocked by the command safety classifier: ${classified.reason}`,
      verdict: "deny",
    }
  }

  if (classified.verdict === "ask") {
    const policy: UnattendedAskPolicy = input.onAskVerdict ?? terminal.unattendedAskPolicy ?? "fail"
    if (policy === "fail") {
      audit({
        command,
        verdict: "ask",
        reason: classified.reason,
        blocked: true,
        source,
        runId: input.runId,
      })
      return {
        ok: false,
        reason: `command requires confirmation (${classified.reason}); unattended ask-policy is "fail"`,
        verdict: "ask",
      }
    }
    if (policy === "consent") {
      return runPersonalEgressOperation(
        input.credentialContext ?? {},
        () => runViaDockConsent(input, command, classified.reason, source),
        true
      )
    }
    // policy === "run" — explicit opt-in, fall through to headless exec.
  }

  return runPersonalEgressOperation(
    input.credentialContext ?? {},
    () => execHeadless(input, command, classified.verdict as "allow" | "ask", source),
    true
  )
}

/**
 * The `consent` ask-policy: delegate to the visible-dock consent path
 * (`runTerminalDockAction` — same gate + trust broker the chat affordance
 * and the agent's terminal_dock_* tools use).
 */
async function runViaDockConsent(
  input: HeadlessExecInput,
  command: string,
  reason: string,
  source: "workflow" | "agent"
): Promise<HeadlessExecOutcome> {
  if (!input.chatSessionId) {
    return {
      ok: false,
      reason: `command requires confirmation (${reason}); the consent fallback needs a chat session`,
      verdict: "ask",
    }
  }
  // C02: when running inside an existing persistent headless session, request
  // consent via the trust broker and execute IN THAT SAME SESSION so its cwd,
  // env, shell, and sandbox isolation are preserved instead of spawning an
  // unrelated fresh dock tab.
  if (input.sessionId) {
    const { requestAgentTrust } = await import("./agent-trust")
    const approved = await requestAgentTrust({
      signal: input.signal,
      chatSessionId: input.chatSessionId,
      tabId: input.sessionId,
      tabTitle: `headless:${input.sessionId}`,
      commandPreview: command,
    })
    input.signal?.throwIfAborted()
    if (!approved) {
      audit({
        command,
        verdict: "ask",
        reason: `${reason} (consent denied for persistent headless session)`,
        blocked: true,
        source,
        runId: input.runId,
      })
      return {
        ok: false,
        reason: "user denied command execution in persistent terminal session",
        verdict: "ask",
      }
    }
    const outcome = await execHeadless(input, command, "ask", source)
    return outcome.ok ? { ...outcome, viaConsent: true } : outcome
  }
  const { runTerminalDockAction } = await import("./dock-tool-handler")
  const result = await runTerminalDockAction({
    signal: input.signal,
    chatSessionId: input.chatSessionId,
    credentialContext: input.credentialContext,
    action: "spawn",
    args: {
      command,
      cwd: input.cwd,
      shell: input.shell,
      timeoutSec: input.timeoutMs ? Math.ceil(input.timeoutMs / 1000) : undefined,
    },
  })
  if ("sessionId" in result && result.sessionId) {
    const { retainTerminalPersonalEgress } = await import("./personal-egress")
    retainTerminalPersonalEgress(input.credentialContext ?? {}, result.sessionId)
  }
  if (!result.ok) {
    audit({
      command,
      verdict: "ask",
      reason: `${reason} (dock consent path: ${result.reason})`,
      // Losing completion observability after the write is not a refusal.
      blocked: result.code !== "command_sent_unobserved",
      source,
      runId: input.runId,
    })
    return { ok: false, reason: result.reason, verdict: "ask" }
  }
  if ("records" in result) {
    // Unreachable for the spawn action — narrow defensively.
    return { ok: false, reason: "unexpected dock result shape", verdict: "ask" }
  }
  audit({
    command,
    verdict: "ask",
    reason: `${reason} (ran via dock consent)`,
    blocked: false,
    source,
    runId: input.runId,
    exitCode: result.exitCode ?? null,
  })
  return {
    ok: true,
    exitCode: result.exitCode ?? null,
    output: result.output ?? "",
    outputTruncated: result.outputTruncated,
    durationMs: 0,
    timedOut: false,
    verdict: "ask",
    viaConsent: true,
  }
}

/** Execute on the host backend. */
async function execHeadless(
  input: HeadlessExecInput,
  command: string,
  verdict: "allow" | "ask",
  source: "workflow" | "agent"
): Promise<HeadlessExecOutcome> {
  const { isHeadlessHost } = await import("@/lib/platform/detect")
  const { isTauri } = await import("@/lib/tauri")
  // Anything without a local PTY runs on the host it is attached to, over the
  // same routed `terminal_exec` RPC. This used to be gated on `isHeadlessHost()`
  // alone, so a workflow's terminal step failed outright in a browser paired to
  // a cognia-server — "requires the desktop app" — even though the RPC it needed
  // was already there and already capability-gated.
  if (isHeadlessHost() || (!isTauri() && selectTerminalTransportChain().length > 0)) {
    return execOnRemoteHost(input, command, verdict, source)
  }

  if (!isTauri()) {
    // Web standalone: no host of any kind. There is nothing to run on.
    return { ok: false, reason: "headless terminal execution requires a connected host" }
  }
  const [{ invoke }, { retainHeadlessPersonalEgress }] = await Promise.all([
    import("@tauri-apps/api/core"),
    import("./personal-egress"),
  ])
  input.signal?.throwIfAborted()
  let result: RustHeadlessResult
  try {
    if (input.sessionId) {
      retainHeadlessPersonalEgress(input.credentialContext ?? {}, input.sessionId)
      result = await invoke<RustHeadlessResult>("terminal_headless_run", {
        sessionId: input.sessionId,
        command,
        timeoutMs: input.timeoutMs,
      })
    } else {
      result = await invoke<RustHeadlessResult>("terminal_headless_exec", {
        command,
        cwd: input.cwd,
        shell: input.shell,
        env: input.env,
        timeoutMs: input.timeoutMs,
        sandboxed: readTerminalSettings()?.sandboxed ?? false,
      })
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: message, verdict }
  }

  if (result.pendingSessionId) {
    retainHeadlessPersonalEgress(input.credentialContext ?? {}, result.pendingSessionId)
  }
  if (result.error) return { ok: false, reason: result.error, verdict }

  audit({
    command,
    verdict,
    reason: verdict === "ask" ? 'ask verdict ran under policy "run"' : "allowed by classifier",
    blocked: false,
    source,
    runId: input.runId,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
  })

  if (result.timedOut) {
    return {
      ok: true,
      exitCode: null,
      output: result.output,
      durationMs: result.durationMs,
      timedOut: true,
      verdict,
    }
  }
  return {
    ok: true,
    exitCode: result.exitCode,
    output: result.output,
    durationMs: result.durationMs,
    timedOut: false,
    verdict,
  }
}

/**
 * Run one command on a host this shell does not own — the headless Node backend, a
 * paired cognia-server, or the desktop a phone is attached to.
 *
 * The constraints below are the execution plane's, not a policy choice: the
 * routed `terminal_exec` RPC is a one-shot capture with no session, no sandbox
 * policy and no shell selection, so anything asking for those is refused by
 * name rather than run under different rules than the caller asked for.
 */
async function execOnRemoteHost(
  input: HeadlessExecInput,
  command: string,
  verdict: "allow" | "ask",
  source: "workflow" | "agent"
): Promise<HeadlessExecOutcome> {
  const reject = (reason: string): HeadlessExecOutcome => {
    audit({
      command,
      verdict,
      reason,
      blocked: true,
      source,
      runId: input.runId,
    })
    return { ok: false, reason, verdict }
  }

  if (input.sessionId) {
    return reject(
      "persistent headless terminal sessions are unavailable on the remote execution plane"
    )
  }

  const sandboxed = readTerminalSettings()?.sandboxed ?? false
  if (sandboxed) {
    return reject("sandboxed headless execution is unavailable on the remote execution plane")
  }
  if (input.shell?.trim()) {
    return reject("custom shells are unavailable on the remote execution plane")
  }

  const { transport } = await import("@/lib/tauri")
  input.signal?.throwIfAborted()
  const startedAt = Date.now()
  let result: ServerExecResult
  try {
    result = await transport.call<ServerExecResult>(
      "terminal_exec",
      {
        command,
        args: [],
        cwd: input.cwd,
        env: input.env,
        timeoutMs: input.timeoutMs,
        shell: true,
      },
      { signal: input.signal }
    )
  } catch (err) {
    if (input.signal?.aborted && err === input.signal.reason) throw err
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: message, verdict }
  }

  const durationMs = Date.now() - startedAt
  const output = [result.stdout, result.stderr].filter(Boolean).join("\n")
  audit({
    command,
    verdict,
    reason: verdict === "ask" ? 'ask verdict ran under policy "run"' : "allowed by classifier",
    blocked: false,
    source,
    runId: input.runId,
    exitCode: result.exitCode,
    durationMs,
  })

  return {
    ok: true,
    exitCode: result.timedOut ? null : result.exitCode,
    output,
    durationMs,
    timedOut: result.timedOut,
    verdict,
  }
}
