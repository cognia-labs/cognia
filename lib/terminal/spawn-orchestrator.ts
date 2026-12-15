"use client"

/**
 * Spawn orchestrator — single entry point the dock's "+ New" affordance
 * (and any other user-initiated terminal flow) calls to:
 *
 *   1. Resolve the effective shell + cwd from project / settings.
 *   2. Run the pre-spawn veto hook
 *      (`dispatchTerminalWillSpawn` — plugins can deny or mutate).
 *   3. Spawn the `TerminalSession` via the Tauri command.
 *   4. Register the live instance in `session-registry` + UI row in
 *      `terminal-store`.
 *   5. Wire session events to store mutators (status, cwd, exit).
 *   6. Fire `dispatchTerminalLifecycle("spawned" / "exited")` for plugin
 *      audit listeners.
 *
 * The orchestrator is the single seam where plugin policy meets the
 * Rust session boundary, so audit / veto stay in one place rather than
 * scattered through component callbacks.
 */

import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import { isTauri } from "@/lib/tauri"
import { isRemoteHostActive } from "@/lib/tauri/transport-routing"

import type { BaseTerminalSession } from "./base-session"
import type { SessionInfo } from "./types"
import { selectTerminalTransportChain } from "./pick-transport"
import { TerminalSession } from "./session"
import { getLiveSession, registerLiveSession, unregisterLiveSession } from "./session-registry"
import { getConfiguredCompanionEndpointResolver, RemoteTerminalSession } from "./transport-ws"
import type { SpawnRequest } from "./types"
import type { SshHostProfile } from "./ssh-profiles"
import { findProfile, type TerminalProfile } from "./profiles"
import { attachProfileStartupCommands } from "./startup-commands"
import { classifyTerminalHostError, type TerminalHostState } from "./host-state"
import {
  captureActiveTerminalRemoteTarget,
  captureSessionRemoteTarget,
  isRemoteTerminalSessionRow,
  type BoundTerminalRemoteTarget,
} from "./host-target"

export type SpawnOutcome =
  | { kind: "spawned"; sessionId: string; shell: string }
  | { kind: "denied"; reason?: string }
  | { kind: "error"; message: string }

export interface TerminalStoreLike {
  /**
   * Takes `SessionInfo` itself rather than a hand-copied subset of its fields.
   * The copy had drifted: `kind` / `profileId` / `hostId` arrived with SSH tabs
   * and never made it here, so `rehydrate.ts` — which must pass them or a
   * restored SSH tab renders as a local shell called "ssh" — could not type-check
   * against this seam.
   */
  registerSession(
    info: SessionInfo,
    opts?: {
      title?: string
      agentSpawner?: string
      agentSpawnerMessageId?: string
      launchSpec?: SpawnRequest
      sshLaunchSnapshot?: unknown
    }
  ): void
  replaceSession?(
    oldId: string,
    info: SessionInfo,
    opts?: {
      title?: string
      agentSpawner?: string
      agentSpawnerMessageId?: string
      launchSpec?: SpawnRequest
      sshLaunchSnapshot?: unknown
    }
  ): void
  removeSession(id: string): void
  setSessionStatus(id: string, status: "idle" | "running" | "exited"): void
  setSessionExit(id: string, exitCode: number | null, confirmed?: boolean): void
  setSessionCwd(id: string, cwd: string): void
  pushPrompt(id: string, startMs: number): void
  closePrompt(id: string, endMs: number): void
  pushCommand(id: string, record: { cmd: string; exitCode: number | null; endedAt: number }): void
  setHostState?(state: TerminalHostState, message?: string | null): void
  /** Mark a background tab as having new output (activity badge). */
  markTabActivity?(id: string): void
  /** Used by `restartFromDock` to read the previous row's shell/cwd/host/spec for respawn. */
  sessions: Record<
    string,
    {
      id: string
      shell: string
      cwd: string | null
      projectId: string | null
      extensionId: string | null
      agentSpawner: string | null
      agentSpawnerMessageId?: string | null
      /** Absent on rows persisted before the field existed: a local PTY. */
      kind?: SessionInfo["kind"]
      origin?: SessionInfo["origin"]
      remoteHost?: SessionInfo["remoteHost"]
      profileId?: string
      sandboxed?: boolean
      launchSpec?: SpawnRequest
      exitConfirmed?: boolean
    }
  >
}

export interface SpawnFromDockInput {
  /** Pre-resolved spawn request — caller already did shell-detect + project override. */
  req: SpawnRequest
  /** Live store (`useTerminalStore.getState()`); injected so tests can stub. */
  store: TerminalStoreLike
  /** Test seam — swap the spawn function in unit tests. */
  spawn?: typeof TerminalSession.spawn
  /** Test seam for exercising ordered transport fallback. */
  transportSpawns?: Array<(req: SpawnRequest) => Promise<BaseTerminalSession>>
  /** Test seam — swap the plugin hook bus. */
  hooks?: ReturnType<typeof getPluginEventHooks>
  /**
   * Tab label, for a spawn whose name is not derivable from the shell.
   *
   * A remote spawn carries a profile id and the host answers with whatever it
   * resolved, so an SSH session opened this way would otherwise be labelled by
   * the host's shell rather than by the saved host the user picked.
   */
  title?: string
  /**
   * Identity of the agent driving this spawn — set when the dock is
   * spawned via the `terminal_dock_*` MCP tool path
   * (`lib/terminal/dock-tool-handler.ts`). `terminal-store` scopes
   * agent visibility by this key so the agent only sees its own tabs.
   */
  agentSpawner?: string
  /**
   * The assistant message the spawning tool call belongs to, so the tab's
   * "Locate in conversation" can land on that turn rather than at the end of
   * the session. Ignored without `agentSpawner` — a user-spawned tab has no
   * originating message.
   */
  agentSpawnerMessageId?: string
  /**
   * When true, `onTerminalWillSpawn` hooks may still veto (`deny`) the spawn
   * but cannot alter `shell`, `args`, `cwd`, or `profileId` (managed terminal
   * agents run a fixed executable and workspace identity).
   */
  lockLaunchIdentity?: boolean
  /**
   * Run on this machine's PTY even while a remote Host is selected.
   *
   * The default chain follows the active Host, which is right for a tab the
   * user opens. A caller whose process must live next to local state — a
   * Sites preview whose readiness probe dials this machine's `localhost` —
   * pins it here instead; with no local PTY (a browser or phone shell) the
   * spawn fails rather than landing on another machine.
   */
  local?: boolean
  /**
   * Pin a remote spawn to an already-captured Host target (used by
   * `restartFromDock` so restarting a remote tab never drifts to a newly
   * selected Host — T04, T14). Caller owns `.release()` when passed explicitly.
   */
  boundRemoteTarget?: BoundTerminalRemoteTarget
  /** Replace an existing store row in-place on success (`restartFromDock`). */
  replacesSessionId?: string
  /** Skip `dispatchTerminalWillSpawn` when caller already ran the veto gate. */
  skipWillSpawnHook?: boolean
  /** Locked SSH target snapshot captured when spawning an SSH session (A06). */
  sshLaunchSnapshot?: { profile: SshHostProfile; allProfiles: readonly SshHostProfile[] }
}

/** This machine's PTY, and nothing else — for {@link SpawnFromDockInput.local}. */
function localSpawnChain(): Array<(req: SpawnRequest) => Promise<BaseTerminalSession>> {
  return isTauri() ? [TerminalSession.spawn.bind(TerminalSession)] : []
}

/**
 * Build a bound remote spawn chain (`ws` -> `webrtc`) that:
 *   1. Captures a single {@link BoundTerminalRemoteTarget} up front (T14),
 *   2. Synchronizes the exact launch configuration once and fails closed when
 *      refused instead of falling back to Host `default` (T13, T01, T02),
 *   3. Shares a single `requestId` across WS -> WebRTC fallback so a lost WS
 *      acknowledgement reattaches instead of spawning a second PTY (T15).
 */
async function prepareBoundRemoteSpawnChain(
  req: SpawnRequest,
  transports: ReadonlyArray<"ws" | "webrtc">,
  providedTarget?: BoundTerminalRemoteTarget
): Promise<{
  chain: Array<(spawnReq: SpawnRequest) => Promise<BaseTerminalSession>>
  effectiveReq: SpawnRequest
  release: () => void
}> {
  const ownsTarget = !providedTarget
  const target =
    providedTarget ??
    (await captureActiveTerminalRemoteTarget({
      endpointResolver: getConfiguredCompanionEndpointResolver(),
    }))
  try {
    const { acquireRemoteLaunchProfile } = await import("./host-profiles")
    const lease = await acquireRemoteLaunchProfile(req, { target })
    const requestId = crypto.randomUUID()
    const effectiveReq: SpawnRequest = {
      ...req,
      profileId: lease.profileId,
    }
    const spawnOptions = {
      requestId,
      logicalProfileId: lease.logicalProfileId,
    }
    const chain = transports.map((leg) =>
      leg === "ws"
        ? (r: SpawnRequest) => RemoteTerminalSession.spawnBound(r, target, spawnOptions)
        : (r: SpawnRequest) => RemoteTerminalSession.spawnWanBound(r, target, spawnOptions)
    )
    return {
      chain,
      effectiveReq,
      release: () => {
        lease.release()
        if (ownsTarget) target.release()
      },
    }
  } catch (error) {
    if (ownsTarget) target.release()
    throw error
  }
}

/**
 * Hard ceiling on how long the underlying `terminal_spawn` may take before
 * we give up and surface an error. The Rust spawn is near-instant; a stall
 * means something is wedged (the historical "stuck terminal blocks all new
 * terminals" bug). Resolving to an `error` outcome lets the caller show a
 * toast instead of hanging forever with no feedback.
 */
const SPAWN_TIMEOUT_MS = 15_000

/** Reject if `p` hasn't settled within `ms`, cleaning up a late success. */
function withTimeout<T>(
  p: Promise<T>,
  ms: number,
  label: string,
  onLateSuccess: (value: T) => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      reject(new Error(`${label} timed out after ${ms}ms`))
    }, ms)
    p.then(
      (value) => {
        clearTimeout(timer)
        if (timedOut) {
          onLateSuccess(value)
          return
        }
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

function sameStringArray(a?: readonly string[], b?: readonly string[]): boolean {
  const left = a ?? []
  const right = b ?? []
  return left.length === right.length && left.every((value, idx) => value === right[idx])
}

function sameStringRecord(
  a?: Readonly<Record<string, string>>,
  b?: Readonly<Record<string, string>>
): boolean {
  const leftKeys = a ? Object.keys(a) : []
  const rightKeys = b ? Object.keys(b) : []
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(
    (key) => Object.prototype.hasOwnProperty.call(b, key) && a?.[key] === b?.[key]
  )
}

function cloneSpawnRequest(req: SpawnRequest): SpawnRequest {
  return {
    ...req,
    ...(req.args ? { args: [...req.args] } : {}),
    ...(req.env ? { env: { ...req.env } } : {}),
  }
}

function launchIdentityChanged(original: SpawnRequest, mutated: SpawnRequest): boolean {
  return (
    mutated.shell !== original.shell ||
    !sameStringArray(mutated.args, original.args) ||
    !sameStringRecord(mutated.env, original.env) ||
    mutated.cwd !== original.cwd ||
    mutated.profileId !== original.profileId
  )
}

/**
 * Spawn a terminal end-to-end. Returns:
 *   * `spawned` with the new session id on success,
 *   * `denied` when a plugin's `onTerminalWillSpawn` returned "deny",
 *   * `error` for any other failure (Tauri command threw, timed out, etc.).
 */
export async function spawnFromDock(input: SpawnFromDockInput): Promise<SpawnOutcome> {
  const hooks = input.hooks ?? getPluginEventHooks()
  const configuredTransports =
    input.spawn || input.transportSpawns || input.local ? [] : selectTerminalTransportChain()
  const usesBoundRemoteChain =
    !input.spawn &&
    !input.transportSpawns &&
    !input.local &&
    (Boolean(input.boundRemoteTarget) ||
      configuredTransports.some((leg) => leg === "ws" || leg === "webrtc"))

  const staticSpawnChain = input.spawn
    ? [input.spawn]
    : (input.transportSpawns ??
      (input.local
        ? localSpawnChain()
        : configuredTransports.includes("tauri-channel")
          ? [TerminalSession.spawn.bind(TerminalSession)]
          : []))

  if (!usesBoundRemoteChain && staticSpawnChain.length === 0) {
    return {
      kind: "error",
      message: input.local ? "local terminal unavailable" : "terminal transport unavailable",
    }
  }
  // The host-state badge describes the selected Host. A pinned local spawn or a
  // cross-host session restart says nothing about a different selected Host.
  const reportsHostState = (!input.local || !isRemoteHostActive()) && !input.boundRemoteTarget

  // A02: capture the active remote target BEFORE awaiting async plugin veto
  // hooks so switching Hosts during hook execution cannot redirect the spawn.
  let preCapturedTarget: BoundTerminalRemoteTarget | undefined = input.boundRemoteTarget
  let ownsPreCapturedTarget = false
  if (usesBoundRemoteChain && !preCapturedTarget) {
    try {
      preCapturedTarget = await captureActiveTerminalRemoteTarget({
        endpointResolver: getConfiguredCompanionEndpointResolver(),
      })
      ownsPreCapturedTarget = true
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (reportsHostState) input.store.setHostState?.(classifyTerminalHostError(err), message)
      return { kind: "error", message }
    }
  }

  // 1. Veto / mutate gate.
  // For managed launches (`lockLaunchIdentity`), snapshot an independent deep
  // copy of the original request BEFORE running hooks and pass a separate copy
  // to hooks so in-place `args`/`env` mutation cannot bypass validation or leak
  // into the spawned process; hooks may only veto (`deny`), and allowed spawns
  // always launch from the preserved original snapshot (F10).
  const lockedOriginal = input.lockLaunchIdentity ? cloneSpawnRequest(input.req) : null
  let req = lockedOriginal ? cloneSpawnRequest(lockedOriginal) : input.req
  try {
    if (!input.skipWillSpawnHook) {
      const hookInput = cloneSpawnRequest(input.req)
      const veto = await hooks.dispatchTerminalWillSpawn(hookInput)
      if (veto.decision === "deny") {
        if (ownsPreCapturedTarget) preCapturedTarget?.release()
        return { kind: "denied" }
      }
      const nextReq = veto.req as SpawnRequest
      if (lockedOriginal) {
        if (
          launchIdentityChanged(lockedOriginal, hookInput) ||
          launchIdentityChanged(lockedOriginal, nextReq)
        ) {
          if (ownsPreCapturedTarget) preCapturedTarget?.release()
          return {
            kind: "denied",
            reason:
              "Terminal hook cannot alter a managed agent's executable, arguments, environment, workspace, or profile identity",
          }
        }
        req = cloneSpawnRequest(lockedOriginal)
      } else {
        req = nextReq
      }
    }
  } catch (err) {
    if (ownsPreCapturedTarget) preCapturedTarget?.release()
    throw err
  }

  // 2. Spawn. Bounded by a timeout so a wedged backend surfaces as an
  // error the dock can toast, never an indefinite silent hang.
  let session: BaseTerminalSession | null = null
  let lastError: unknown = new Error("terminal transport unavailable")
  let releaseRemoteResources: (() => void) | null = null
  const lateSessions: BaseTerminalSession[] = []
  let settledSessionId: string | null = null
  let spawnFinished = false
  try {
    let spawnChain = staticSpawnChain
    let effectiveReq = req as SpawnRequest
    if (usesBoundRemoteChain) {
      const remoteLegs = input.boundRemoteTarget
        ? (["ws", "webrtc"] as const)
        : configuredTransports.filter(
            (leg): leg is "ws" | "webrtc" => leg === "ws" || leg === "webrtc"
          )
      const prepared = await prepareBoundRemoteSpawnChain(
        effectiveReq,
        remoteLegs,
        preCapturedTarget
      )
      spawnChain = prepared.chain
      effectiveReq = prepared.effectiveReq
      releaseRemoteResources = prepared.release
    }

    const sharesRequestId = usesBoundRemoteChain && spawnChain.length > 1
    const attemptTimeout = Math.max(1, Math.floor(SPAWN_TIMEOUT_MS / spawnChain.length))
    for (const spawn of spawnChain) {
      try {
        session = await withTimeout(
          spawn(effectiveReq),
          attemptTimeout,
          "terminal spawn",
          (lateSession) => {
            // A05: when LAN and WAN share one `requestId`, keep late sessions
            // open until the fallback chain finishes — never detach prematurely
            // (which would prevent killing an orphan if every fallback fails),
            // and detach rather than killing if the winning leg adopted the same PTY.
            if (sharesRequestId) {
              if (!spawnFinished) {
                lateSessions.push(lateSession)
                return
              }
              if (settledSessionId && lateSession.info.id === settledSessionId) {
                void lateSession.detach().catch(() => undefined)
                return
              }
            }
            void lateSession.kill().catch((error) => {
              console.warn("terminal spawn cleanup failed:", error)
            })
          }
        )
        settledSessionId = session.info.id
        break
      } catch (error) {
        lastError = error
      }
    }
    if (!session) throw lastError
    const pendingLate = lateSessions.splice(0)
    for (const late of pendingLate) {
      if (late.info.id === settledSessionId) {
        void late.detach().catch(() => undefined)
      } else {
        void late.kill().catch(() => undefined)
      }
    }
  } catch (err) {
    const orphans = lateSessions.splice(0)
    for (const orphan of orphans) {
      void orphan.kill().catch(() => undefined)
    }
    const message = err instanceof Error ? err.message : String(err)
    if (reportsHostState) input.store.setHostState?.(classifyTerminalHostError(err), message)
    return { kind: "error", message }
  } finally {
    spawnFinished = true
    releaseRemoteResources?.()
    if (ownsPreCapturedTarget) preCapturedTarget?.release()
  }

  // 3. Register (or replace in-place when restarting).
  registerLiveSession(session)
  if (reportsHostState) input.store.setHostState?.("online")
  const registerOpts = {
    ...(input.title ? { title: input.title } : {}),
    ...(input.agentSpawner ? { agentSpawner: input.agentSpawner } : {}),
    ...(input.agentSpawnerMessageId ? { agentSpawnerMessageId: input.agentSpawnerMessageId } : {}),
    ...(input.sshLaunchSnapshot ? { sshLaunchSnapshot: input.sshLaunchSnapshot } : {}),
    launchSpec: req as SpawnRequest,
  }
  if (input.replacesSessionId) {
    if (input.store.replaceSession) {
      input.store.replaceSession(input.replacesSessionId, session.info, registerOpts)
    } else {
      input.store.removeSession(input.replacesSessionId)
      input.store.registerSession(session.info, registerOpts)
    }
  } else {
    input.store.registerSession(session.info, registerOpts)
  }

  // 4-5. Command capture + integration/exit → store wiring. Shared with
  // the reload-reattach path (`lib/terminal/rehydrate.ts`).
  wireSessionToStore(session, input.store, hooks)

  // 6. Audit the spawn.
  hooks.dispatchTerminalLifecycle({
    kind: "spawned",
    sessionId: session.info.id,
    projectId: session.info.projectId,
    extensionId: session.info.extensionId,
  })

  return { kind: "spawned", sessionId: session.info.id, shell: session.info.shell }
}

/**
 * Wire a live session's events into the store: command capture (OSC 633
 * has no command-line frame, so we infer it from input bytes), integration
 * events → status / cwd / prompt / history, and exit → exit badge + audit
 * + registry cleanup. Shared by `spawnFromDock` and the reload-reattach
 * path so a reattached session behaves identically to a fresh one.
 */
export function wireSessionToStore(
  session: BaseTerminalSession,
  store: TerminalStoreLike,
  hooks: ReturnType<typeof getPluginEventHooks> = getPluginEventHooks()
): void {
  const capture = installCommandCapture(session)

  // Activity badge — mark the tab when data arrives while it's not the active
  // tab. The guard uses a lightweight subscription that does not buffer; it only
  // flips a boolean, so it's cheap even on high-throughput PTY output.
  // B02: use `tapData` (never `onData`) so observing background activity never
  // drains the early-data buffer before mount or prevents remount replay.
  const subscribeActivity =
    typeof session.tapData === "function"
      ? session.tapData.bind(session)
      : session.onData.bind(session)
  subscribeActivity(() => {
    store.markTabActivity?.(session.info.id)
  })

  session.onIntegration((event) => {
    switch (event.kind) {
      case "prompt_start":
        store.pushPrompt(session.info.id, Date.now())
        break
      case "prompt_end":
        store.closePrompt(session.info.id, Date.now())
        break
      case "command_start":
        store.setSessionStatus(session.info.id, "running")
        capture.markCommandStart()
        break
      case "command_end": {
        store.setSessionStatus(session.info.id, "idle")
        // `takeCapturedCommand()` is consume-once — capture exactly once and
        // share between the in-memory ring and the durable history write.
        const cmd = capture.takeCapturedCommand()
        const endedAt = Date.now()
        store.pushCommand(session.info.id, {
          cmd,
          exitCode: event.exit_code,
          endedAt,
        })
        // exit_code here is the LAST command's exit, not the shell
        // process's exit; the row's exitCode is only set on session exit.
        persistCommandHistory(session, store, cmd, event.exit_code)
        fanOutCommandTrigger(session, store, cmd, event.exit_code, endedAt)
        break
      }
      case "cwd_changed":
        store.setSessionCwd(session.info.id, event.cwd)
        break
      default:
        break
    }
  })

  session.onExit((code) => {
    store.setSessionExit(session.info.id, code, session.processExitConfirmed)
    // Best-effort cleanup so the registry doesn't leak handles for exited
    // shells. The store row stays so the user sees the "exited" badge until
    // they explicitly close the tab.
    unregisterLiveSession(session.info.id)
    hooks.dispatchTerminalLifecycle({
      kind: "exited",
      sessionId: session.info.id,
      projectId: session.info.projectId,
      extensionId: session.info.extensionId,
      exitCode: code,
    })
  })
}

/**
 * Persist one executed command to the durable history table (ADR-0039
 * phase 2). Fire-and-forget: history must never break the terminal, so
 * every failure path degrades to "not recorded".
 *
 * Gates, in order:
 *   1. non-blank command,
 *   2. `terminal.autocomplete.persistHistory` setting (default on),
 *   3. PII check — lines that look like secrets are never persisted.
 */
function persistCommandHistory(
  session: BaseTerminalSession,
  store: TerminalStoreLike,
  cmd: string,
  exitCode: number | null
): void {
  if (!cmd || cmd.trim().length === 0) return
  void (async () => {
    const [{ useSettingsStore }, { hasNoLeakingPii }, { recordTerminalHistory }] =
      await Promise.all([
        import("@/stores/settings/settings-store"),
        import("@cognia/redact"),
        import("@/lib/db/terminal-history"),
      ])
    const persist =
      useSettingsStore.getState().settings?.terminal?.autocomplete?.persistHistory !== false
    if (!persist) return
    if (!hasNoLeakingPii(cmd)) return
    await recordTerminalHistory({
      command: cmd,
      shell: session.info.shell,
      cwd: store.sessions[session.info.id]?.cwd ?? null,
      exitCode,
      sessionId: session.info.id,
      projectId: session.info.projectId,
    })
  })().catch(() => {
    // Best-effort — history persistence must never surface as a terminal error.
  })
}

/**
 * Fan a finished command out to `trigger.terminal.command` workflow
 * subscriptions. Fire-and-forget — the dispatcher itself applies the
 * user-spawned-only, blank-command, and PII gates
 * (`lib/terminal/command-trigger.ts`), and a workflow failure must never
 * surface as a terminal error.
 */
function fanOutCommandTrigger(
  session: BaseTerminalSession,
  store: TerminalStoreLike,
  cmd: string,
  exitCode: number | null,
  endedAt: number
): void {
  const row = store.sessions[session.info.id]
  void (async () => {
    const { dispatchTerminalCommandTriggers } = await import("./command-trigger")
    await dispatchTerminalCommandTriggers({
      sessionId: session.info.id,
      projectId: session.info.projectId,
      agentSpawner: row?.agentSpawner ?? null,
      command: cmd,
      exitCode,
      endedAt,
    })
  })().catch(() => {
    // Best-effort — trigger fan-out must never break the terminal.
  })
}

/**
 * Explicit kill — used by the dock's tab close button. Removes the
 * store row and the live registry entry, plus fires the lifecycle hook
 * for plugin audit consistency with the exited path.
 * Strict callers retain ownership on a refused or timed-out termination.
 */
export async function killFromDock(
  sessionId: string,
  store: TerminalStoreLike,
  hooks: ReturnType<typeof getPluginEventHooks> = getPluginEventHooks(),
  options: { strict?: boolean } = {}
): Promise<void> {
  const { getLiveSession } = await import("./session-registry")
  const session = getLiveSession(sessionId)
  if (session) {
    try {
      const termination = session.kill()
      if (options.strict) {
        await withTimeout(termination, SPAWN_TIMEOUT_MS, "terminal stop", () => {})
      } else {
        await termination
      }
    } catch (err) {
      // Managed user processes must retain a retryable handle when termination
      // fails. Existing dock callers keep their historical best-effort close.
      if (options.strict) throw err
      console.warn(`spawn-orchestrator: kill threw for ${sessionId}:`, err)
    }
    hooks.dispatchTerminalLifecycle({
      kind: "killed",
      sessionId,
      projectId: session.info.projectId,
      extensionId: session.info.extensionId,
    })
  }
  unregisterLiveSession(sessionId)
  store.removeSession(sessionId)
}

/**
 * Close this device's attachment while leaving the host-owned process alive.
 * The session remains available to other viewers and can be listed and
 * reattached after a renderer or application restart.
 */
export async function detachFromDock(
  sessionId: string,
  store: Pick<TerminalStoreLike, "removeSession">,
  hooks: ReturnType<typeof getPluginEventHooks> = getPluginEventHooks()
): Promise<void> {
  const session = getLiveSession(sessionId)
  if (session) {
    try {
      await session.detach()
    } catch (err) {
      console.warn(`spawn-orchestrator: detach threw for ${sessionId}:`, err)
      throw err
    }
    // A session nothing can reattach to (a serial port) closes on detach, so
    // plugins see the same lifecycle as an explicit kill.
    if (session.reattachable === false) {
      hooks.dispatchTerminalLifecycle({
        kind: "killed",
        sessionId,
        projectId: session.info.projectId,
        extensionId: session.info.extensionId,
      })
    }
  }
  unregisterLiveSession(sessionId)
  store.removeSession(sessionId)
}

/**
 * Marker for a restart this function will not perform, followed by `:<kind>`.
 *
 * A marker, like `SSH_PROFILE_NOT_ON_HOST`, because this module has no
 * translator and the caller decides what to do instead.
 */
export const RESTART_NOT_LOCAL_PTY = "restart_not_local_pty"

/**
 * Restart a tab by killing the old session and spawning a fresh one
 * with the same shell + cwd + agent identity. Used by the right-click
 * "Restart" action and by exited-tab one-click revival.
 *
 * The previous row's `cwd` is preferred over the original spawn `cwd`
 * because it reflects where the user actually was when the shell died.
 *
 * Local PTYs only, and refused BEFORE the old session is killed. An SSH row's
 * `shell` is the display string `ssh user@host` and a serial row's is
 * `/dev/ttyUSB0 (115200 8N1)`, so respawning either through `spawnFromDock`
 * started a local shell with that string as its argv: the SSH tab came back as
 * a local `ssh` with no jump chain, forwards or keyring, and the serial tab as
 * a command that does not exist. Neither carries enough to rebuild itself
 * here; an SSH tab is reconnected from its saved profile by the caller.
 */
const inFlightRestarts = new Map<string, Promise<SpawnOutcome>>()

export async function restartFromDock(input: {
  sessionId: string
  store: TerminalStoreLike
  /** Rows + cols come from the active xterm instance. */
  rows: number
  cols: number
  spawn?: typeof TerminalSession.spawn
  hooks?: ReturnType<typeof getPluginEventHooks>
}): Promise<SpawnOutcome> {
  // C01: serialize/deduplicate concurrent Restart requests for the same tab so
  // two parallel restarts never spawn two replacement tabs.
  const existing = inFlightRestarts.get(input.sessionId)
  if (existing) return existing
  const promise = restartFromDockImpl(input).finally(() => {
    if (inFlightRestarts.get(input.sessionId) === promise) {
      inFlightRestarts.delete(input.sessionId)
    }
  })
  inFlightRestarts.set(input.sessionId, promise)
  return promise
}

async function restartFromDockImpl(input: {
  sessionId: string
  store: TerminalStoreLike
  rows: number
  cols: number
  spawn?: typeof TerminalSession.spawn
  hooks?: ReturnType<typeof getPluginEventHooks>
}): Promise<SpawnOutcome> {
  const hooks = input.hooks ?? getPluginEventHooks()
  const previous = input.store.sessions[input.sessionId]
  if (!previous) {
    return { kind: "error", message: `unknown session: ${input.sessionId}` }
  }
  // Rows persisted before `kind` existed lack it and are local PTYs.
  if (previous.kind && previous.kind !== "localPty") {
    return { kind: "error", message: `${RESTART_NOT_LOCAL_PTY}:${previous.kind}` }
  }
  // Extension pseudoterminals are driven by plugin callbacks, not a shell argv.
  if (previous.extensionId) {
    return { kind: "error", message: `${RESTART_NOT_LOCAL_PTY}:extension` }
  }

  const spec = previous.launchSpec
  const baseRespawnReq: SpawnRequest = {
    ...(spec ? { ...spec } : { shell: previous.shell, rows: input.rows, cols: input.cols }),
    shell: spec?.shell ?? previous.shell,
    profileId: spec?.profileId ?? previous.profileId,
    rows: input.rows,
    cols: input.cols,
    cwd: previous.cwd ?? spec?.cwd ?? undefined,
    projectId: previous.projectId ?? spec?.projectId ?? undefined,
    extensionId: undefined,
    sandboxed: spec?.sandboxed ?? previous.sandboxed,
  }

  // 1. Run plugin pre-spawn veto BEFORE stopping the existing session so a
  // denied restart leaves the running session untouched (T04).
  const veto = await hooks.dispatchTerminalWillSpawn(baseRespawnReq)
  if (veto.decision === "deny") {
    return { kind: "denied" }
  }
  const respawnReq = veto.req as SpawnRequest

  // 2. Pin execution target to the session's original Host BEFORE stopping it
  // so a global Host switch never moves a restart onto another machine (T04).
  const isRemoteSession = isRemoteTerminalSessionRow(previous)
  let boundRemoteTarget: BoundTerminalRemoteTarget | undefined
  if (!input.spawn) {
    if (isRemoteSession) {
      try {
        boundRemoteTarget = await captureSessionRemoteTarget(
          previous.remoteHost ?? { id: null, label: "" },
          { endpointResolver: getConfiguredCompanionEndpointResolver() }
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { kind: "error", message }
      }
    } else if (!isTauri()) {
      return { kind: "error", message: "local terminal unavailable" }
    }
  }

  try {
    // 3. Stop the old live session strictly without deleting the store row yet.
    // If termination is refused (e.g. `not_controller` or `host_offline`), keep
    // both the live handle and the tab intact.
    const live = getLiveSession(input.sessionId)
    // A09: when a remote tab was only marked exited because transport reconnect
    // timed out (exitConfirmed === false), refuse silently spawning a duplicate
    // process while the original Host PTY may still be alive.
    if (!live && previous.exitConfirmed === false) {
      return {
        kind: "error",
        message: "previous process exit was not confirmed after transport disconnect",
      }
    }
    if (live) {
      if (!live.isExited && live.info.alive !== false) {
        try {
          await withTimeout(live.kill(), SPAWN_TIMEOUT_MS, "terminal stop", () => {})
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return { kind: "error", message }
        }
        hooks.dispatchTerminalLifecycle({
          kind: "killed",
          sessionId: input.sessionId,
          projectId: live.info.projectId,
          extensionId: live.info.extensionId,
        })
        input.store.setSessionExit(input.sessionId, null)
      }
      unregisterLiveSession(input.sessionId)
    }

    // 4. Spawn replacement on the pinned target and swap the store row in-place.
    // If replacement fails, the old row remains visible as exited (with its
    // scrollback and launchSpec intact) so the user can retry.
    const outcome = await spawnFromDock({
      req: respawnReq,
      store: input.store,
      spawn: input.spawn,
      hooks,
      agentSpawner: previous.agentSpawner ?? undefined,
      agentSpawnerMessageId: previous.agentSpawnerMessageId ?? undefined,
      local: !input.spawn && !isRemoteSession ? true : undefined,
      boundRemoteTarget,
      replacesSessionId: input.sessionId,
      skipWillSpawnHook: true,
    })
    // A21: re-run the profile's startupCommands on Restart just like initial launch.
    if (outcome.kind === "spawned" && respawnReq.profileId) {
      try {
        const { useSettingsStore } = await import("@/stores/settings")
        const profiles = (
          useSettingsStore.getState().settings?.terminal as
            { profiles?: TerminalProfile[] } | undefined
        )?.profiles
        const profile = findProfile(profiles, respawnReq.profileId)
        const nextLive = getLiveSession(outcome.sessionId)
        if (nextLive && profile?.startupCommands?.length) {
          attachProfileStartupCommands(nextLive, profile.startupCommands)
        }
      } catch {
        /* best effort when settings store is unavailable in isolated unit tests */
      }
    }
    return outcome
  } finally {
    boundRemoteTarget?.release()
  }
}

/**
 * Wrap `session.write` so we can keep a per-session capture of the most
 * recent fully-typed command line. Sufficient for the history panel
 * pre-OSC 633 `E`. Handles BS/DEL for in-line edits; arrow-key edits
 * remain approximate.
 */
function installCommandCapture(session: BaseTerminalSession): {
  markCommandStart: () => void
  takeCapturedCommand: () => string
} {
  let pendingLine = ""
  let nextWriteToken = 0
  let lastPendingToken: number | null = null
  const completedQueue: Array<{ token: number; line: string }> = []
  let activeCommand = ""
  let activeToken: number | null = null
  let armed = false
  let reentrant = false

  const applyCapturedBytes = (data: Uint8Array | string, token: number): boolean => {
    const str = typeof data === "string" ? data : new TextDecoder().decode(data)
    let touchedPending = false
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i)
      if (c === 0x0d || c === 0x0a) {
        // C07: enqueue submitted line rather than overwriting an active command.
        completedQueue.push({ token, line: pendingLine })
        if (completedQueue.length > 16) completedQueue.shift()
        pendingLine = ""
        touchedPending = true
        lastPendingToken = token
        continue
      }
      if (c === 0x7f || c === 0x08) {
        if (pendingLine.length > 0) {
          pendingLine = pendingLine.slice(0, -1)
          touchedPending = true
          lastPendingToken = token
        }
        continue
      }
      if (c === 0x03) {
        pendingLine = ""
        completedQueue.length = 0
        touchedPending = true
        lastPendingToken = token
        continue
      }
      if (c === 0x1b) {
        if (i + 1 < str.length) {
          const next = str.charCodeAt(i + 1)
          if (next === 0x5b || next === 0x4f) {
            let j = i + 2
            while (j < str.length) {
              const cj = str.charCodeAt(j)
              if (cj >= 0x40 && cj <= 0x7e) {
                j++
                break
              }
              j++
            }
            i = j - 1
            continue
          }
          i++
          continue
        }
        continue
      }
      if (c < 0x20) continue
      pendingLine += str[i]
      touchedPending = true
      lastPendingToken = token
    }
    return touchedPending
  }

  const rollbackCapture = (token: number, prevPendingLine: string, touchedPending: boolean) => {
    for (let i = completedQueue.length - 1; i >= 0; i--) {
      if (completedQueue[i]!.token === token) completedQueue.splice(i, 1)
    }
    if (activeToken === token) {
      activeCommand = ""
      activeToken = null
      armed = false
    }
    if (touchedPending && lastPendingToken === token) {
      pendingLine = prevPendingLine
      lastPendingToken = null
    }
  }

  // C07: record tentatively BEFORE awaiting the transport so an OSC 633 `C`
  // arriving before the write ACK still locks the submitted command label, and
  // roll back if the write rejects. Guard re-entrancy so `writeConfirmed`
  // delegating synchronously to `write` never double-captures.
  const wrapWriteMethod = (
    original: (data: Uint8Array | string) => Promise<void>
  ): ((data: Uint8Array | string) => Promise<void>) => {
    return async (data) => {
      if (reentrant) {
        return original(data)
      }
      const token = ++nextWriteToken
      const prevPendingLine = pendingLine
      const touchedPending = applyCapturedBytes(data, token)
      reentrant = true
      let pendingPromise: Promise<void>
      try {
        pendingPromise = original(data)
      } catch (error) {
        reentrant = false
        rollbackCapture(token, prevPendingLine, touchedPending)
        throw error
      }
      reentrant = false
      try {
        await pendingPromise
      } catch (error) {
        rollbackCapture(token, prevPendingLine, touchedPending)
        throw error
      }
    }
  }

  const originalWrite = session.write.bind(session)
  ;(session as unknown as { write: BaseTerminalSession["write"] }).write =
    wrapWriteMethod(originalWrite)
  if (typeof session.writeConfirmed === "function") {
    const originalWriteConfirmed = session.writeConfirmed.bind(session)
    ;(
      session as unknown as { writeConfirmed: BaseTerminalSession["writeConfirmed"] }
    ).writeConfirmed = wrapWriteMethod(originalWriteConfirmed)
  }

  return {
    markCommandStart: () => {
      // C07: lock the submitted line at OSC 633 C so later Enters typed while
      // the command runs cannot corrupt its history or Quick Fix command label.
      const next = completedQueue.shift()
      activeCommand = next?.line ?? ""
      activeToken = next?.token ?? null
      armed = true
    },
    takeCapturedCommand: () => {
      if (!armed) return ""
      armed = false
      const out = activeCommand
      activeCommand = ""
      activeToken = null
      return out
    },
  }
}
