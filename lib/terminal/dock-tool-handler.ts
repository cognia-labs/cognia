"use client"

/**
 * Renderer-side dispatcher for the agent's `terminal_dock_*` MCP tool
 * calls. Wave 1 of the dock↔agent unification: the agent's MCP tool no
 * longer spawns its own `child_process` siblings of the user's dock —
 * the four `terminal_dock_*` tools are the terminal module's tools
 * contribution (`./agent-tools.ts`), the sidecar proxies them through the
 * existing `plugin_tool_exec` stream (`sidecar/src/tools/plugin/server.ts`),
 * and the renderer's `lib/plugin/bridge/agent-tool-dispatch.ts:handlePluginToolExec`
 * routes them by declared name to the module, which calls here.
 *
 * Result: the bytes the agent "types" land in the user's visible PTY.
 * One shell, one cwd, one history. No more parallel terminal universes.
 *
 * Every action re-reads `settings.terminal.exposeDockToAgents` so a
 * mid-session toggle off immediately denies the next call — defence in
 * depth even though the manifest wouldn't have been emitted in the
 * first place when the gate is off.
 */

import { requestAgentTrust } from "./agent-trust"
import { awaitCommandEnd } from "./await-command-end"
import { runInDockTab } from "./run-in-dock"
import { ensureHostCapabilities } from "./host-capabilities"
import { resolveDefaultShell } from "./shell-detect"
import { spawnFromDock } from "./spawn-orchestrator"
import { useSettingsStore } from "@/stores/settings"
import { useTerminalStore } from "@/stores/terminal/terminal-store"
import type { TerminalDockAction } from "./dock-tool-schemas"

import { getLiveSession } from "./session-registry"
import { spawnerMessage } from "./spawner-message-arg"

export interface RunTerminalDockActionInput {
  /** One of "spawn" | "write" | "read_recent" | "wait_for_exit". */
  action: TerminalDockAction
  signal?: AbortSignal
  credentialContext?: import("@/lib/execution/personal-credential").PersonalCredentialContext
  /** Tool arguments as serialised by the model. Validated per action. */
  args: Record<string, unknown>
  /** Chat session id passed through `plugin_tool_exec` — scopes the consent grant. */
  chatSessionId: string
}

/** Discriminated result the sidecar surfaces back to the model as JSON text. */
export type DockActionResult =
  | {
      ok: true
      sessionId: string
      exitCode?: number | null
      /** What the command printed, control sequences stripped. */
      output?: string
      /** Output was capped or a command boundary was missing from the capture. */
      outputTruncated?: boolean
      /** `wait_for_exit` only: the finished command line, from the tab's command ring. */
      command?: string
    }
  | { ok: true; records: Array<{ cmd: string; exitCode: number | null; endedAt: number }> }
  | {
      ok: false
      reason: string
      code?: "shell_integration_unsupported" | "command_sent_unobserved"
      sessionId?: string
    }

const DEFAULT_SPAWN_ROWS = 24
const DEFAULT_SPAWN_COLS = 80

/**
 * Dispatch table for the four `terminal_dock_*` actions. Each branch is
 * a thin wrapper over an existing renderer helper:
 *
 *   spawn         → spawnFromDock (+ runInDockTab when a command is given)
 *   write         → runInDockTab (handles consent + write + wait_for_exit)
 *   read_recent   → reads the lastCommands ring buffer in terminal-store
 *   wait_for_exit → installs an onIntegration listener and resolves on
 *                   the next command_end OSC 633 D event
 */
export async function runTerminalDockAction(
  input: RunTerminalDockActionInput
): Promise<DockActionResult> {
  input.signal?.throwIfAborted()
  // Defence-in-depth gate. The manifest wouldn't have been emitted
  // when this is false, but the model could still emit a stale
  // tool_use after the user flipped it off mid-conversation.
  if (!readExposeDockToAgents()) {
    return { ok: false, reason: "agent terminal access is disabled" }
  }

  switch (input.action) {
    case "spawn":
      return runSpawn(input)
    case "write":
      return runWrite(input)
    case "read_recent":
      return runReadRecent(input)
    case "wait_for_exit":
      return runWaitForExit(input)
    default:
      return { ok: false, reason: `unknown action: ${input.action as string}` }
  }
}

function readExposeDockToAgents(): boolean {
  try {
    return useSettingsStore.getState().settings?.terminal?.exposeDockToAgents === true
  } catch {
    // Store not initialised (very early renderer boot) — fail closed.
    return false
  }
}

function readRunInDockTimeoutMs(): number {
  try {
    const sec = useSettingsStore.getState().settings?.terminal?.runInDockTimeoutSec
    if (typeof sec === "number" && Number.isFinite(sec) && sec >= 5 && sec <= 600) {
      return sec * 1000
    }
  } catch {
    /* fall through */
  }
  return 60_000
}

function pickTimeoutMs(args: Record<string, unknown>): number {
  const raw = args.timeoutSec
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 5 && raw <= 600) {
    return raw * 1000
  }
  return readRunInDockTimeoutMs()
}

async function runSpawn(input: RunTerminalDockActionInput): Promise<DockActionResult> {
  const { args, chatSessionId } = input
  const command = typeof args.command === "string" ? args.command : null
  const cwd = typeof args.cwd === "string" ? args.cwd : undefined
  const projectId = typeof args.projectId === "string" ? args.projectId : undefined
  const terminalSettings = useSettingsStore.getState().settings?.terminal as
    | {
        defaultShell?: string
        enableShellIntegration?: boolean
        forceUtf8?: boolean
        sandboxed?: boolean
      }
    | undefined
  // C13: inherit the resolved default shell whenever `args.shell` is empty or
  // omitted rather than forwarding `""` as an explicit executable path.
  const explicitShell = typeof args.shell === "string" ? args.shell.trim() : ""
  const shell =
    explicitShell.length > 0
      ? explicitShell
      : resolveDefaultShell({
          settingShell: terminalSettings?.defaultShell,
          hostDefaultShell: (await ensureHostCapabilities().catch(() => null))?.defaultShell,
        })
  input.signal?.throwIfAborted()
  const sandboxed = terminalSettings?.sandboxed ?? false
  const forceUtf8 = terminalSettings?.forceUtf8 ?? true

  if (command) {
    // Spawn + run + wait — all handled by the existing helper.
    const outcome = await runInDockTab({
      chatSessionId,
      credentialContext: input.credentialContext,
      signal: input.signal,
      newTab: {
        req: {
          rows: DEFAULT_SPAWN_ROWS,
          cols: DEFAULT_SPAWN_COLS,
          shell,
          cwd,
          projectId,
          forceUtf8,
          sandboxed,
        },
      },
      command,
      timeoutMs: pickTimeoutMs(args),
    })
    return mapRunInDockOutcome(outcome)
  }

  // Bare spawn — just open a tab. No consent needed because nothing is
  // being written. The session is registered to the agent via the
  // `agentSpawner` field so the dock's agent-only filter picks it up.
  const store = useTerminalStore.getState()
  const enableShellIntegration = terminalSettings?.enableShellIntegration ?? true
  const result = await spawnFromDock({
    req: {
      rows: DEFAULT_SPAWN_ROWS,
      cols: DEFAULT_SPAWN_COLS,
      shell,
      cwd,
      projectId,
      enableShellIntegration,
      forceUtf8,
      sandboxed,
    },
    store,
    agentSpawner: chatSessionId,
    ...spawnerMessage(chatSessionId),
  })
  if (result.kind === "spawned") {
    if (input.credentialContext) {
      const { retainTerminalPersonalEgress } = await import("./personal-egress")
      retainTerminalPersonalEgress(input.credentialContext, result.sessionId)
    }
    return { ok: true, sessionId: result.sessionId }
  }
  if (result.kind === "denied") {
    return { ok: false, reason: "plugin policy denied terminal spawn" }
  }
  return { ok: false, reason: result.message ?? "spawn failed" }
}

async function runWrite(input: RunTerminalDockActionInput): Promise<DockActionResult> {
  const { args, chatSessionId } = input
  const tabId = typeof args.tabId === "string" ? args.tabId : null
  const command = typeof args.command === "string" ? args.command : null
  if (!tabId) return { ok: false, reason: "missing tabId" }
  if (!command) return { ok: false, reason: "missing command" }

  const outcome = await runInDockTab({
    chatSessionId,
    credentialContext: input.credentialContext,
    signal: input.signal,
    tabId,
    command,
    timeoutMs: pickTimeoutMs(args),
  })
  return mapRunInDockOutcome(outcome)
}

/**
 * Read an agent-owned tab's recent command ring.
 *
 * Scoped to tabs this chat session spawned. Unlike `write` and
 * `wait_for_exit`, this path has no consent prompt of its own — it used to look
 * the row up by raw id, so an agent could read the command history of the
 * user's own tabs, or of another chat's. `sessionsForAgent` is the store
 * selector that has always documented this scoping; this is its first caller.
 *
 * The two consented actions deliberately stay id-addressed: an explicit
 * per-(chat, tab) grant through `requestAgentTrust` is the right authorization
 * for driving a tab the user owns, and narrowing them by `agentSpawner` would
 * break that supported flow.
 */
function runReadRecent(input: RunTerminalDockActionInput): DockActionResult {
  const { args, chatSessionId } = input
  const tabId = typeof args.tabId === "string" ? args.tabId : null
  if (!tabId) return { ok: false, reason: "missing tabId" }
  const lineLimit =
    typeof args.lineLimit === "number" && args.lineLimit >= 1 && args.lineLimit <= 50
      ? Math.floor(args.lineLimit)
      : 10
  const row = useTerminalStore
    .getState()
    .sessionsForAgent(chatSessionId)
    .find((candidate) => candidate.id === tabId)
  if (!row) return { ok: false, reason: `unknown session: ${tabId}` }
  const records = row.lastCommands.slice(-lineLimit).map((c) => ({
    cmd: c.cmd,
    exitCode: c.exitCode,
    endedAt: c.endedAt,
  }))
  return { ok: true, records }
}

async function runWaitForExit(input: RunTerminalDockActionInput): Promise<DockActionResult> {
  const { args, chatSessionId } = input
  const tabId = typeof args.tabId === "string" ? args.tabId : null
  if (!tabId) return { ok: false, reason: "missing tabId" }

  const session = getLiveSession(tabId)
  if (!session) return { ok: false, reason: `session ${tabId} is not live` }

  const row = useTerminalStore.getState().sessions[tabId]
  // Consent — same scope as runInDockTab so an existing grant carries
  // through. We don't actually write anything here, but we want the
  // user to have approved this tab for this chat session.
  const trusted = await requestAgentTrust({
    chatSessionId,
    tabId,
    tabTitle: row?.customTitle ?? row?.title ?? tabId,
    commandPreview: "(wait_for_exit)",
    signal: input.signal,
  })
  input.signal?.throwIfAborted()
  if (!trusted) return { ok: false, reason: "user denied terminal access" }

  // The wait starts after the command did, so `output` is what it printed from
  // here on — the stream cannot be read backwards.
  const ended = await awaitCommandEnd(session, {
    timeoutMs: pickTimeoutMs(args),
    signal: input.signal,
  })
  if (ended.kind === "timeout") return { ok: false, reason: "timeout", sessionId: tabId }
  if (ended.kind === "write_failed") return { ok: false, reason: ended.message }
  if (ended.kind === "unsupported") return unsupportedResult(tabId, ended.reason)
  if (ended.kind === "exited") {
    return { ok: false, reason: `session ${tabId} exited before the command finished` }
  }
  // `spawn-orchestrator` pushes the ring row from the same integration event;
  // by the time the wait settles (after the end chunk) it has landed.
  const updated = useTerminalStore.getState().sessions[tabId]
  const last = updated?.lastCommands?.[updated.lastCommands.length - 1]
  return {
    ok: true,
    sessionId: tabId,
    exitCode: ended.exitCode,
    output: ended.output,
    outputTruncated: ended.truncated,
    command: last?.cmd ?? "",
  }
}

function mapRunInDockOutcome(outcome: Awaited<ReturnType<typeof runInDockTab>>): DockActionResult {
  switch (outcome.kind) {
    case "ok":
      return {
        ok: true,
        sessionId: outcome.sessionId,
        exitCode: outcome.exitCode,
        output: outcome.output,
        outputTruncated: outcome.outputTruncated,
      }
    case "denied":
      return { ok: false, reason: "user denied terminal access" }
    case "timeout":
      return {
        ok: false,
        reason: `timeout (session ${outcome.sessionId})`,
        sessionId: outcome.sessionId,
      }
    case "unsupported":
      return unsupportedResult(outcome.sessionId, outcome.reason)
    case "sent":
      return {
        ok: false,
        code: "command_sent_unobserved",
        reason: `Command was sent to session ${outcome.sessionId} and may still be running. Completion, exit code, and output cannot be observed by this tool (${outcome.reason ?? "shell_integration_disabled"}). Do not send it again.`,
        sessionId: outcome.sessionId,
      }
    case "error":
      return { ok: false, reason: outcome.message }
  }
}

function unsupportedResult(sessionId: string, reason: string | null): DockActionResult {
  return {
    ok: false,
    code: "shell_integration_unsupported",
    reason: `command status unavailable (session ${sessionId}): ${reason ?? "shell_integration_disabled"}`,
  }
}
