import { createCliTranslator } from "../i18n"
/**
 * Owns the live `AgentSession` and drives turns from the React side. Thin: the
 * turn loop, event→action mapping, and the deferred permission gate are all in
 * `turn-engine.ts` / `state/*` (pure, separately tested). The hook just holds
 * the session/abort/gate in refs and exposes imperative actions to the UI.
 */
import { useCallback, useEffect, useMemo, useRef } from "react"
import os from "node:os"
import path from "node:path"

import {
  compactSession,
  HOST_OWNED_TRANSCRIPT_CONTROL,
  sessionControl,
} from "@/lib/ai/agent/execution/sidecar-client"
import {
  createAgentExecutionHandle,
  FrozenModelBindingError,
  type AgentExecutionHandle,
} from "@/lib/ai/agent/execution/agent-execution-handle"
import type { AgentMessageOrigin } from "@cognia/agent-contracts/message-origin"
import type { ResolvedAgentExecutionSpec } from "@cognia/agent-config-types/agent-execution"
import { WORKFLOW_COPILOT_ALLOWED_TOOLS } from "@/lib/workflow/editor/copilot-prompts"

import {
  createAgentSession,
  type AgentModelOption,
  type AgentSession,
} from "../../agent/session-runner"
import { runManualCompact } from "../../agent/manual-compact"
import { mintSessionId } from "../../agent/run"
import { sessionOwnedBy } from "../../agent/subagent-session-id"
import { cliWorkspaceCaptureUnavailableReason } from "../../agent/runtime/unified-runtime"
import { mintRunId, mintTurnId } from "../../agent/runtime/turn-events"
import { openWorkerTurnCapture } from "../../worker/workspace-client"
import { readToolApprovals } from "../../agent/tool-approvals"
import { approvalKey, commandIsAutoApprovable } from "../../agent/command-approval"
import { resolveHome, resolveWorkspaceConfig } from "../../config/load"
import { isTrusted } from "../../config/trusted-folders"
import { resolveBackendModel, unlistedModeModel, withModeModel } from "../../config/active-model"
import { incognitoBackendNotice } from "../runtime/incognito-notice"
import { sandboxPlatformNotice } from "../runtime/sandbox-notice"
import { selectedModeModel } from "../../config/agent-mode"
import { realTranscriptFs, type TranscriptFs } from "../../agent/transcript"
import { SIDECAR_EVENT } from "../../runtime/protocol"
import { cliSidecarTransport } from "../../runtime/shared-sidecar"
import { createHookRunner, type HookRunner } from "../runtime/hook-runner"
import { createCheckpointCapture, type CheckpointCapture } from "../runtime/checkpoint-capture"
import {
  checkpointRecordPaths,
  prepareRedoFiles,
  canRetryRestore,
  createMemoryRootedCheckpointFs,
  realCheckpointFs,
  type NotRestored,
} from "../runtime/checkpoint-store"
import {
  prepareConversationRedo,
  conversationCuttable,
  cutConversation,
  persistedUserTurns,
} from "../runtime/conversation-cut"
import { createGateController, runTurn } from "./turn-engine"
import type { PermissionResponder } from "../../agent/permission-gate"
import { captureEventToActions, canonicalEnvelopeToActions } from "../state/event-mapper"
import type { AgentEventEnvelope } from "@cognia/agent-config-types/agent-execution"
import { sidecarEventToMcpLog } from "../runtime/mcp-log-model"
import { defaultMcpLogFileWriter, type McpLogFileWriter } from "../runtime/mcp-log-file"
import { clearExternalLink, resumeContinuityNotice } from "../../agent/external-session-link"
import {
  isBuiltinBackend,
  supportsFeature,
  type BackendCapabilities,
} from "../runtime/backend-capabilities"
import { classifyError } from "../format/error-classify"
import { parseRateLimitHeaders, rateLimitWarning } from "../format/rate-limits"
import {
  permissionChoicesForRequest,
  initialChoiceIndex,
} from "../components/overlays/PermissionOverlay"
import type {
  CapturePermissionDecision,
  RunAndCaptureResult,
} from "@/lib/ai/agent/execution/capture-types"
import { resolveCliLoggingConfig } from "../../config/schema"
import type { ResolvedConfig } from "../../config/schema"
import type { ThinkingLevel } from "../../config/schema"
import type { EffortTier } from "@/lib/ai/thinking-level"
import type { Cell, LogInput, PermissionMode, TuiAction } from "../state/types"
import { sidecarExitedLog, turnErrorLog, turnLifecycleLog } from "../runtime/log-ingest"

export type CreateSession = (params: {
  config: ResolvedConfig
  sessionId?: string
  sessionKind?: import("@cognia/agent-config-types").SessionKind
  onResolvedExecutionSpec?: (
    spec: ResolvedAgentExecutionSpec,
    nativeFileCheckpointing: boolean
  ) => void
  onToolHostStatus?: (snapshot: import("../../agent/tool-host/status").ToolHostSnapshot) => void
  /** Ask the built-in sidecar for pre-mutation file snapshots (`/rewind`). */
  fileCheckpoints?: boolean
  /** Where the session keeps its transcript; the in-memory store under `--no-session`. */
  transcriptFs?: TranscriptFs
  /** Incognito (`--no-session`): nothing on disk; see `AgentSessionParams.incognito`. */
  incognito?: boolean
}) => AgentSession

/** Summary of one partial `apply_patch` recovery snapshot held by the sidecar. */
export interface PatchPartialRecoverySummary {
  recoveryId: string
  written: Array<{
    path: string
    action: "create" | "modify" | "delete"
    recoverable: boolean
  }>
  failed: { path: string; reason: string }
  pending: Array<{ path: string; action: "create" | "modify" | "delete" }>
}

/** Result returned by the sidecar's version-checked partial-patch restore control. */
export interface PatchPartialRestoreResult {
  recoveryId: string
  restored: string[]
  conflicts: Array<{ path: string; reason: string }>
  errors: Array<{ path: string; reason: string }>
}

/** What a `/rewind` restores: the conversation, the files touched since the
 * checkpoint, or both. */
export type RewindScope = "conversation" | "files" | "both"

interface NativeCheckpoint {
  seq: number
  messageId: string
  label: string
  ts: number
  userTurns: number
}

/** One `/rewind` target as the picker shows it. */
export interface RewindCheckpoint {
  seq: number
  label: string
  ts: number
  fileCount: number
  /** Only the files can go back: the turn is no longer in the conversation. */
  filesOnly: boolean
}

export interface AgentSessionApi {
  /** Stream one turn into the transcript. Resolves the captured reply (text +
   * usage) on success, or `null` when the turn errored. Plain chat ignores the
   * return; `/goal` + `/loop` feed it to their turn-drivers. */
  send(
    prompt: string,
    preparePrompt?: () => Promise<string>,
    /** Set only for text a person typed here; absent, the turn is unattributed. */
    messageOrigin?: AgentMessageOrigin
  ): Promise<RunAndCaptureResult | null>
  /** True while a send is running OR queued behind the in-flight one. */
  sendInFlight(): boolean
  /** Deliver mid-turn steering into the live session when the active runtime
   * supports it (`session.steer`, P12). Resolves `true` if delivered live,
   * `false` if unsupported (caller should fall back to follow-up queue). */
  steer?(text: string): Promise<boolean>
  abort(): void
  resolvePermission(decision: CapturePermissionDecision): void
  isCurrentPermission?(
    request: import("@cognia/agent-config-types").PermissionRequestEvent
  ): boolean
  /**
   * Deny every approval the agent is still waiting on, and say how many.
   *
   * Interrupting is not the same as walking away. The agent is blocked on a
   * question, and stopping the turn without answering it leaves the tool call
   * suspended: with Pi it kept the process parked and the turn ran on. Denial
   * is the answer that matches the gesture — nothing was approved.
   */
  denyPendingPermissions(message: string): number
  /** Add a tool to the live "Allow always" set so its subsequent requests are
   * auto-approved this session — no overlay, no waiting. Called when the user
   * picks "Allow always" so the same tool stops re-prompting mid-turn (the
   * persisted store is only re-read on session respawn). */
  rememberApproval(toolName: string): void
  clear(newSessionId: string): Promise<void>
  resume(sessionId: string, cells: Cell[]): Promise<void>
  switchModel(model: string): Promise<void>
  /** List models advertised by the live external session; empty for built-in or pre-session. */
  listModels(): Promise<AgentModelOption[]>
  /**
   * The thinking tiers the live external session's model publishes, projected
   * onto the app ladder. `[]` = the session answers and has no depth axis;
   * `null` = the surface could not be read (no live session where asking one
   * would spawn a thread, or a read failure) — the caller offers the generic
   * ladder instead. Built-in sessions never answer; their ladder is config-side.
   */
  listThinkingLevels(): Promise<EffortTier[] | null>
  /**
   * Apply a thinking pick to the live external session now, returning the model
   * id it reports afterwards (Devin encodes effort in the model id, so the pick
   * lands as a variant switch). `undefined` = nothing live / no axis / "off" —
   * the pick then rides the next turn's reasoningEffort as before.
   */
  applyThinkingLevel(level: ThinkingLevel): Promise<string | undefined>
  switchMode(mode: PermissionMode): Promise<void>
  switchThinking(level: ThinkingLevel, pluginTools?: boolean): Promise<void>
  switchProvider(provider: string, model?: string): Promise<void>
  /** Switch the hosting agent backend and start a new transcript. */
  switchBackend(backend: string): Promise<void>
  /** Switch the active agent mode (built-in or custom). The mode's prompt /
   * tools / model / permission fold deep into resolved SendOptions, so the
   * session is recreated to take effect on the next turn. */
  switchAgentMode(modeId: string, modeModel?: string): Promise<void>
  /** Switch the session working directory (`/cd`). Like the model, the cwd folds
   * deep into resolved SendOptions and drives the sidecar respawn, so the live
   * session is dropped and recreated under the new cwd on the next turn. */
  changeCwd(dir: string, workspace?: { config: ResolvedConfig; trusted: boolean }): Promise<void>
  /** Re-resolve SendOptions on the next turn (after an MCP/skill/plugin toggle)
   * without respawning the sidecar. No-op when no session is live yet. */
  invalidate(patch?: Partial<ResolvedConfig>): void
  /** Bootstrap/reuse this session's sidecar for manual CLI child dispatch. */
  prepareForSubagent?(signal?: AbortSignal): Promise<void>
  /** Attach an explicitly requested preview to a cold external session without sending a turn. */
  preparePreviewHost?(signal: AbortSignal): Promise<boolean>
  requestSubagentPermission?: PermissionResponder
  awaitSubagentApprovals?: () => Promise<void>
  reloadHooks?(): Promise<void>
  /** Manually compact the live session's context (`/compact`), both dispatch
   * paths. No-op (with a notice) until a turn has spawned the sidecar. */
  compact(focus?: string, fromCheckpoint?: number): Promise<void>
  /** Stop one running SDK-native task projected in the existing Agents board. */
  stopTask(taskId: string): Promise<boolean>
  /** List the rewind checkpoints captured this session (newest-first). */
  listCheckpoints(): RewindCheckpoint[]
  /**
   * Go back to a checkpoint by seq: undo the file changes of that turn and every
   * later one, and/or drop those turns from the conversation (`cells` =
   * current). Refused while a turn is running.
   */
  rewind(seq: number, scope: RewindScope, cells: Cell[]): Promise<void>
  redo(): Promise<void>
  /** List active version-checked partial `apply_patch` recovery snapshots for this session. */
  listPatchRecoveries(): Promise<PatchPartialRecoverySummary[]>
  /** Restore unmodified files from a partial `apply_patch` recovery snapshot by id. */
  recoverPartialPatch(recoveryId: string): Promise<void>
  /**
   * Drop the user turn at `cells[index]` and everything after it, re-minting the
   * session under the same id. Drives the in-place cut of edit-and-resend; its
   * default, a fork into a new session that keeps this one, is the sidebar's
   * (`runtime/edit-branch`). Files are not reverted. Resolves whether the
   * conversation was cut; when it was not, a notice says why.
   */
  forkConversationAt(index: number, cells: Cell[]): Promise<boolean>
  /** Enter Workflow Copilot mode: subsequent `send`s route to a dedicated
   * `workflow-editor`-kind session for `workflowId` (and its `wf_*` tools are
   * auto-approved). Idempotent. */
  enterCopilot(workflowId: string): void
  /** Leave copilot mode and tear down the copilot session. */
  exitCopilot(): Promise<void>
  close(): Promise<void>
}

/** Default checkpoint capture: real on-disk shadow store under `~/.cognia`. */
const defaultCreateCheckpoints = (getSessionId: () => string): CheckpointCapture =>
  createCheckpointCapture({
    home: resolveHome(process.env, os.homedir()),
    getSessionId,
    fs: realCheckpointFs,
    now: () => Date.now(),
  })

/**
 * `--no-session` checkpoint capture: `/rewind` still restores workspace files,
 * but the shadows and the prompt-labelled `meta.json` stay in memory.
 */
const ephemeralCreateCheckpoints = (getSessionId: () => string): CheckpointCapture => {
  const home = resolveHome(process.env, os.homedir())
  return createCheckpointCapture({
    home,
    getSessionId,
    fs: createMemoryRootedCheckpointFs(path.join(home, "checkpoints")),
    now: () => Date.now(),
  })
}

/**
 * The line shown when an unrecoverable fault forces the agent session to be torn
 * down and respawned. The transcript is untouched, so without this the next turn
 * silently starts from an empty history while the screen still shows the whole
 * conversation. Names the external backend when one is active, since that is the
 * process whose memory was actually lost.
 */
export function sessionRestartNotice(config: ResolvedConfig): string {
  const backend = config.agentBackend
  const who = backend && backend !== "builtin" ? backend : "the agent"
  return `Agent session restarted — the conversation above is no longer visible to ${who}.`
}

/** Sidecar log events already written to the log file, by event object. */
const writtenSidecarLogs = new WeakSet<object>()

export function useAgentSession({
  config,
  dispatch: dispatchView,
  sessionId,
  mintId = mintSessionId,
  createSession = createAgentSession,
  claimWriter,
  // The process's sidecar transport, which keeps a listener across the
  // sidecar starting (after this mount), crashing and restarting.
  subscribeSidecar = (handler) => cliSidecarTransport.subscribe(SIDECAR_EVENT, handler),
  requestCompact = (sid: string, compactFocus?: string, fromTurnId?: string) =>
    compactSession(sid, compactFocus, {
      ...(fromTurnId ? { fromTurnId } : {}),
      hostOwnedTranscriptControl: HOST_OWNED_TRANSCRIPT_CONTROL,
    }),
  controlSession = sessionControl,
  createHooks = () =>
    createHookRunner({
      home: resolveHome(process.env, os.homedir()),
      osHome: os.homedir(),
      cwd: config.cwd,
      backend: config.agentBackend,
      provider: config.provider,
    }),
  ephemeral = false,
  transcriptFs = realTranscriptFs,
  flushPendingInput,
  onSettled,
  createCheckpoints = ephemeral ? ephemeralCreateCheckpoints : defaultCreateCheckpoints,
  resolveApprovedTools,
  appendMcpLog,
  capabilities,
  onLog = () => {},
}: {
  config: ResolvedConfig
  dispatch: (action: TuiAction) => void
  /** Feed the unified `/logs` buffer. Defaults to a no-op so existing callers
   *  (and every existing test) are unaffected. MCP lines are NOT sent here —
   *  the panel projects `state.mcpLogs` at read time instead. */
  onLog?: (entry: LogInput) => void
  /** What the active backend supports. Only `resume` is read here: without it a
   * `/resume` reloads the transcript onto an agent that has never seen it. */
  capabilities?: BackendCapabilities
  /** The app's current session id (from mount / `/clear` / `/resume`). The
   * lazily-created chat session is bound to it so its on-disk transcript lands
   * under the SAME id `/export`, `/handoff`, `/resume`, and the checkpoint store
   * read from. Without this the runner would mint its own divergent id and
   * `/export` would always report "no turns". */
  sessionId?: string
  mintId?: () => string
  createSession?: CreateSession
  /** Check a retained runner still owns its transcript before reusing it. */
  claimWriter?: (id: string) => void
  /** Subscribe to the sidecar event channel (injected for tests). */
  subscribeSidecar?: (handler: (payload: unknown) => void) => () => void
  /** Send the `agent_compact` control message (injected for tests). */
  requestCompact?: (sessionId: string, focus?: string, fromTurnId?: string) => Promise<void>
  /** Send a `claude_session_control` request (injected for tests). */
  controlSession?: typeof sessionControl
  /** Build the settings.json hook runner (injected for tests). */
  createHooks?: () => HookRunner
  /**
   * `--no-session`: nothing about the conversation may reach disk. Every agent
   * session this hook creates writes its transcript to `transcriptFs` (pass the
   * transient store), `/rewind` keeps its shadows in memory, and the workspace
   * capture records no run.
   */
  ephemeral?: boolean
  /** The session transcript store (`/rewind` and edit cut it). Real disk by default. */
  transcriptFs?: TranscriptFs
  /** Paint the accepted prompt before preprocessing or backend startup can block. */
  flushPendingInput?: () => Promise<void>
  /**
   * The turn boundary: the last queued send settled and the session is idle,
   * whoever started the turn (a typed prompt, `/retry`, `/review`, a plan
   * approval). App delivers the follow-ups queued during the turn here.
   */
  onSettled?: () => void
  /** Build the `/rewind` checkpoint capture (injected for tests). */
  createCheckpoints?: (getSessionId: () => string) => CheckpointCapture
  /** Resolve the persisted "Allow always" tool names to seed the live
   * auto-approve set. Defaults to the `tool-approvals.json` store (cwd-scoped);
   * injected in tests to stay off-disk. */
  resolveApprovedTools?: () => Set<string>
  /** Durable sink for captured MCP logs (`~/.cognia/logs/mcp.log`). Defaults to
   * a home-scoped rotating file writer; injected in tests to stay off-disk. */
  appendMcpLog?: McpLogFileWriter
}): AgentSessionApi {
  // Every RESET replaces the conversation on screen (/clear, /resume, /cd, a
  // provider switch, a rewind cut). Work queued for, or still finishing on, the
  // replaced conversation is fenced by this epoch so it never lands in the new
  // one: a queued send is dropped, a finishing turn's actions are discarded.
  const historyBusyRef = useRef(false)
  const redoRef = useRef<{
    sid: string
    seq: number
    files: ReturnType<ReturnType<typeof prepareRedoFiles>["finish"]>
    conversation?: ReturnType<ReturnType<typeof prepareConversationRedo>>
    native?: NativeCheckpoint[]
  } | null>(null)
  const conversationEpochRef = useRef(0)
  const dispatch = useCallback(
    (action: TuiAction) => {
      if (action.type === "RESET") {
        conversationEpochRef.current += 1
        redoRef.current = null
      }
      dispatchView(action)
    },
    [dispatchView]
  )
  const onSettledRef = useRef(onSettled)
  useEffect(() => {
    onSettledRef.current = onSettled
  }, [onSettled])
  const configRef = useRef(config)
  // Keep the latest config available to the async callbacks below without
  // reading/writing the ref during render (react-hooks/refs).
  useEffect(() => {
    configRef.current = config
  }, [config])
  const unlisted = useMemo(() => unlistedModeModel(config), [config])
  useEffect(() => {
    if (unlisted)
      dispatch({
        type: "NOTICE",
        message: createCliTranslator(config.locale, "cliUiSettings")("unlistedModeModel", {
          provider: config.provider,
          model: unlisted,
        }),
      })
  }, [config.locale, config.provider, unlisted, dispatch])
  // Incognito keeps Cognia's own records off disk, but an external agent keeps
  // its own sessions wherever it always does: say so when the chat starts and
  // whenever `/backend` switches to one.
  const incognitoNotice = useMemo(
    () =>
      incognitoBackendNotice(
        { agentBackend: config.agentBackend, locale: config.locale },
        ephemeral
      ),
    [config.agentBackend, config.locale, ephemeral]
  )
  useEffect(() => {
    if (incognitoNotice)
      dispatch({ type: "NOTICE", message: incognitoNotice, severity: "warn", toast: true })
  }, [incognitoNotice, dispatch])
  // The same honesty for a sandbox that refuses most tools on this platform,
  // at the start and whenever it is switched back on.
  const sandboxNotice = useMemo(
    () =>
      sandboxPlatformNotice({
        agentBackend: config.agentBackend,
        locale: config.locale,
        sandbox: config.sandbox,
      }),
    [config.agentBackend, config.locale, config.sandbox]
  )
  useEffect(() => {
    if (sandboxNotice) dispatch({ type: "NOTICE", message: sandboxNotice })
  }, [sandboxNotice, dispatch])
  // The live app session id, mirrored into a ref so `ensureSession` binds the
  // lazily-created session to it (and tracks `/clear`/`/resume` id changes)
  // without recreating the callback on every id change.
  const sessionIdRef = useRef(sessionId)
  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])
  const sessionRef = useRef<AgentSession | null>(null)
  const copilotRef = useRef<AgentSession | null>(null)
  const sessionGenerationRef = useRef(0)
  // A checkpoint number alone cannot identify a live provider message after a
  // resume. Bind it to the actual transport turn for this session instance.
  const checkpointTurnsRef = useRef(new WeakMap<AgentSession, Map<number, string>>())
  const sessionClosuresRef = useRef(new WeakMap<AgentSession, Promise<void>>())
  const closeOwnedSession = useCallback((session: AgentSession) => {
    let closing = sessionClosuresRef.current.get(session)
    if (!closing) {
      closing = Promise.resolve().then(() => session.close())
      sessionClosuresRef.current.set(session, closing)
    }
    return closing
  }, [])
  const sendInFlightCountRef = useRef(0)
  const uiUnsubscribeRef = useRef<(() => void) | undefined>(undefined)
  const runtimeUnsubscribeRef = useRef<(() => void) | undefined>(undefined)
  const autonomousBusyRef = useRef(false)
  const autonomousCaptureTurnRef = useRef<string | null>(null)
  const pendingRuntimeEventsRef = useRef<AgentEventEnvelope[]>([])
  const compactAbortRef = useRef<AbortController | null>(null)
  const dispatchRuntimeEnvelope = useCallback(
    (envelope: AgentEventEnvelope) => {
      if (
        envelope.event.kind === "lifecycle" &&
        envelope.event.phase === "started" &&
        autonomousCaptureTurnRef.current !== envelope.turnId
      ) {
        autonomousCaptureTurnRef.current = envelope.turnId
        // These notifications arrive after execution may already have written
        // files. Opening a baseline here would invent incomplete history.
        const t = createCliTranslator(configRef.current.locale, "cliUiCommon")
        dispatch({ type: "NOTICE", message: t("workspaceCaptureAutonomousUnavailable") })
      }
      for (const action of canonicalEnvelopeToActions(envelope, {
        autonomous: true,
        permissionHandledByGate: true,
      }))
        dispatch(action)
    },
    [dispatch]
  )
  const attachSessionUi = useCallback(
    (session: AgentSession): AgentSession => {
      uiUnsubscribeRef.current?.()
      runtimeUnsubscribeRef.current?.()
      pendingRuntimeEventsRef.current = []
      autonomousBusyRef.current = false
      autonomousCaptureTurnRef.current = null
      uiUnsubscribeRef.current = session.subscribeUiEvents?.((event) => {
        if (sessionRef.current !== session) return
        if (event.kind === "input-queue-cleared") {
          dispatch({ type: "RESTORE_QUEUED_INPUT", text: event.text, imagePaths: event.imagePaths })
        } else {
          dispatch({
            type: "EXTENSION_UI_UPDATE",
            event: {
              type: "extension_ui_update",
              id: event.id,
              update: event.update,
              sessionId: session.sessionId,
              timestamp: new Date(),
            },
          })
        }
      })
      runtimeUnsubscribeRef.current = session.subscribeEvents?.((envelope) => {
        if (sessionRef.current !== session) return
        if (envelope.event.kind === "lifecycle")
          autonomousBusyRef.current = envelope.event.phase === "started"
        if (envelope.event.kind === "failure") autonomousBusyRef.current = false
        if (sendInFlightCountRef.current > 0) pendingRuntimeEventsRef.current.push(envelope)
        else dispatchRuntimeEnvelope(envelope)
      })
      return session
    },
    [dispatch, dispatchRuntimeEnvelope]
  )
  useEffect(
    () => () => {
      compactAbortRef.current?.abort()
      uiUnsubscribeRef.current?.()
      runtimeUnsubscribeRef.current?.()
    },
    []
  )
  const executionHandleRef = useRef<AgentExecutionHandle | null>(null)
  const checkpointAuthorityRef = useRef<{
    sessionId: string
    mode: "local" | "native"
  } | null>(null)
  const nativeCheckpointsRef = useRef<NativeCheckpoint[]>([])
  const nativeCheckpointSeqRef = useRef(0)
  /** The running turn's persisted position (see `UserCell.turn`). */
  const turnUserTurnsRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const cwdChangeRef = useRef<Promise<void> | null>(null)
  // Serialize `send`s. Several callers can overlap otherwise — a busy-window
  // submit that slips past the render-stale `busy` check, a background-result
  // delivery racing the steer drain, fire-and-forget sends from overlays —
  // and two live turns on one session fan every notification out to both
  // prompt listeners, which is how transcript rows render twice.
  const sendChainRef = useRef<Promise<unknown>>(Promise.resolve())
  const closingRef = useRef(false)
  // Session-only grants (for example when persistence fails). Persisted rules
  // are reread at each request so external revocations take effect live.
  const approvedToolsRef = useRef<Set<string>>(new Set())
  const cwd = config.cwd
  const seedApproved = useCallback(
    () =>
      resolveApprovedTools?.() ??
      readToolApprovals(resolveHome(process.env, os.homedir()), undefined, configRef.current.cwd),
    [resolveApprovedTools]
  )
  const seedApprovedRef = useRef(seedApproved)
  useEffect(() => {
    seedApprovedRef.current = seedApproved
  }, [seedApproved])
  useEffect(() => {
    approvedToolsRef.current = new Set()
  }, [cwd])
  // Live API rate-limit headers: the sidecar's fetch-interceptor emits a
  // `usage_headers` message for every Anthropic response. Fold the
  // `anthropic-ratelimit-*` bag into a snapshot so the /limits panel + footer
  // can show real remaining-quota + reset countdowns (not just plan windows).
  // This subscription is independent of the turn loop, so it survives /clear and
  // /resume and updates whenever a response lands.
  // De-dupes rate-limit toasts: remembers the last warning bucket ("crit" /
  // "exceeded" / null) so a stream of headers near the limit warns once per
  // escalation, and re-warns only after quota recovers.
  const rateWarnLevelRef = useRef<"crit" | "exceeded" | null>(null)
  // Durable MCP-log file sink (rotating `~/.cognia/logs/mcp.log`). Home-scoped;
  // built once (useMemo, not a render-time ref write) so the effect below keeps a
  // stable identity. Injected in tests to stay off-disk.
  // The writer is rebuilt when the logging prefs change (its internal size
  // counter re-seeds lazily from the file), so a `/settings → Logging` change
  // applies from the next captured line.
  const writeMcpLogFile = useMemo<McpLogFileWriter>(
    () =>
      appendMcpLog ??
      defaultMcpLogFileWriter(
        resolveHome(process.env, os.homedir()),
        resolveCliLoggingConfig(config.logging)
      ),
    [appendMcpLog, config.logging]
  )
  // Throttle the "MCP server error" toast so a burst of stderr error lines warns
  // once, not once per line. Holds the epoch ms of the last error toast.
  const mcpErrToastAtRef = useRef(0)
  useEffect(() => {
    const off = subscribeSidecar((payload) => {
      if (!payload || typeof payload !== "object") return
      const type = (payload as { type?: unknown }).type
      // Captured MCP output log (`mcp_log`) + the generic sidecar `log` stream →
      // the `/mcp logs` panel buffer + the durable file, plus a throttled toast
      // on an error so a broken server isn't silent. These events were dropped
      // entirely before (only usage/exit were handled), so MCP diagnostics were
      // invisible.
      if (type === "mcp_log" || type === "log") {
        // Every pane hears the one sidecar bus. A server's log belongs to the
        // session that runs it (or one of its sub-agents, or its workflow
        // copilot); the sidecar's own `log` stream is the whole process's.
        const owner = (payload as { sessionId?: unknown }).sessionId
        if (typeof owner === "string") {
          const own = sessionRef.current?.sessionId ?? sessionIdRef.current
          const mine =
            owner === copilotRef.current?.sessionId ||
            (own !== undefined && sessionOwnedBy(owner, own))
          if (!mine) return
        }
        const entry = sidecarEventToMcpLog(payload, Date.now)
        if (entry) {
          dispatch({ type: "MCP_LOG_APPEND", entry })
          // A process-wide line reaches every pane; the file gets it once.
          if (!writtenSidecarLogs.has(payload)) {
            writtenSidecarLogs.add(payload)
            writeMcpLogFile(entry)
          }
          if (
            entry.level === "error" &&
            (entry.source === "stderr" || entry.source === "diagnostic")
          ) {
            const t = Date.now()
            if (t - mcpErrToastAtRef.current > 8000) {
              mcpErrToastAtRef.current = t
              dispatch({
                type: "TOAST_PUSH",
                severity: "error",
                message: entry.server ? `MCP server "${entry.server}" error` : "MCP server error",
                hint: "Open /mcp logs to see details.",
              })
            }
          }
        }
        // Fall through: a `log` isn't otherwise handled here; `mcp_log` is ours.
        return
      }
      if (type === "usage_headers") {
        const headers = (payload as { headers?: unknown }).headers
        if (!headers || typeof headers !== "object") return
        const snapshot = parseRateLimitHeaders(headers as Record<string, string>, Date.now())
        if (snapshot) {
          dispatch({ type: "SET_RATE_LIMITS", snapshot })
          // Warn when the worst meter crosses into crit/exceeded — the /limits
          // panel had this data but nothing pushed it, so throttling was silent.
          const warn = rateLimitWarning(snapshot)
          const nextLevel = warn?.level ?? null
          if (warn && nextLevel !== rateWarnLevelRef.current) {
            dispatch({
              type: "TOAST_PUSH",
              severity: warn.severity,
              message: warn.message,
              hint: warn.hint,
            })
          }
          rateWarnLevelRef.current = nextLevel
        }
        return
      }
      if (type === "sidecar_exited") {
        // The backend process died. Previously this was received but only mined
        // for rate-limit headers, so an idle-time crash was invisible until the
        // next send failed. Flag it and raise a transient toast so the user knows
        // the backend is down (it respawns automatically on the next message).
        dispatch({ type: "SIDECAR_STATUS", down: true })
        onLog(sidecarExitedLog(Date.now()))
        dispatch({
          type: "TOAST_PUSH",
          severity: "error",
          message: "Agent backend stopped",
          hint: "It restarts automatically on your next message.",
        })
      }
    })
    return off
  }, [subscribeSidecar, dispatch, writeMcpLogFile, onLog])

  // Keep the permission gate stable while replacing its hook implementation.
  // A send already awaiting reload must use the same queue the UI resolves.
  const configuredHooks = useMemo(
    () => createHooks(),
    // The default factory is recreated each render; the hooks it reads change
    // with a built-in toggle (written to the user config) or the folder.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config.builtinHookOverrides, config.cwd]
  )
  const hooksRef = useRef(configuredHooks)
  const hooksFactoryRef = useRef(createHooks)
  useEffect(() => {
    hooksFactoryRef.current = createHooks
  }, [createHooks])
  useEffect(() => {
    hooksRef.current = configuredHooks
  }, [configuredHooks])
  const hookRunner = useMemo<HookRunner>(
    () => ({
      onCapture: (...args) => hooksRef.current.onCapture(...args),
      onStop: (...args) => hooksRef.current.onStop(...args),
      onPrompt: (...args) => hooksRef.current.onPrompt(...args),
      preToolUse: (...args) => hooksRef.current.preToolUse(...args),
      onSessionStart: (...args) => hooksRef.current.onSessionStart(...args),
      onSessionEnd: (...args) => hooksRef.current.onSessionEnd(...args),
      onPermissionRequest: (...args) => hooksRef.current.onPermissionRequest(...args),
      onPermissionDenied: (...args) => hooksRef.current.onPermissionDenied(...args),
    }),
    []
  )
  // `/rewind` checkpoint capture — reads the live session id lazily so it tracks
  // /clear and /resume without being rebuilt.
  // Falls back to the bound id: a model or mode switch leaves nothing live until
  // the next turn, and the session's checkpoints must stay listable meanwhile.
  const getSessionId = useCallback(
    () => sessionRef.current?.sessionId ?? sessionIdRef.current ?? "",
    []
  )
  const checkpoint = useMemo(
    // getSessionId is invoked lazily by the checkpoint controller (on capture /
    // restore), never during render, so reading the ref here is safe.
    // eslint-disable-next-line react-hooks/refs
    () => createCheckpoints(getSessionId),
    [createCheckpoints, getSessionId]
  )
  // The built-in sidecar snapshots a mutating call's targets after the gate
  // allows it and before it runs (sessions are created with `fileCheckpoints`).
  // Reading the file here on the tool-call event instead raced an
  // auto-approved write and missed every builtin and sandboxed editor.
  useEffect(
    () =>
      subscribeSidecar((payload) => {
        if (!payload || typeof payload !== "object") return
        const frame = payload as { type?: unknown; sessionId?: unknown }
        if (frame.type !== "file_pre_mutation") return
        if (frame.sessionId !== sessionRef.current?.sessionId) return
        if (checkpointAuthorityRef.current?.mode === "native") return
        checkpoint.onPreMutationFrame(payload)
      }),
    [subscribeSidecar, checkpoint]
  )

  const gate = useMemo(
    () =>
      createGateController(
        // Gate callbacks run only on a tool request, never during construction.
        // eslint-disable-next-line react-hooks/refs
        (req) => {
          // Fire PermissionRequest + Notification so user hook scripts (and any
          // OS-level notifier they wire) know Claude is waiting on approval.
          hookRunner.onPermissionRequest(req.toolName, req.input)
          const choices = permissionChoicesForRequest(req)
          dispatch({
            type: "OVERLAY_OPEN",
            overlay: {
              kind: "permission",
              req,
              choices,
              // A catastrophic command opens on Deny, so the dangerous answer
              // is never the one a reflex Enter lands on.
              index: initialChoiceIndex(req.toolName, req.input, choices, req.defaultToNo),
            },
          })
        },
        // PreToolUse hooks: a deny blocks the tool before the overlay shows.
        // eslint-disable-next-line react-hooks/refs
        (req) => hookRunner.preToolUse(req.toolName, req.input),
        // Silent auto-approve, from three sources. The tools the user chose
        // "Allow always" for, and the mode whose entire definition is "no
        // prompts": under `bypassPermissions` an approval overlay is not a
        // safeguard, it is the thing the user just turned off. An agent that
        // seals its policy in at spawn (Pi) keeps asking until its session is
        // recreated, and answering those asks HERE is what makes the switch
        // take effect on the turn that is already running.
        //
        // The third is the command itself. `bash` is one tool rated by its
        // worst possible use, so `ls` reached this prompt wearing the same
        // "high risk" badge as `rm -rf`. The classifier reads the actual
        // command line, and a read-only one runs without interrupting anybody.
        //
        // Runs after the PreToolUse pre-check, so a hook deny still wins over
        // bypass. Both refs are read only when the model requests a tool
        // mid-turn, never during render.
        // eslint-disable-next-line react-hooks/refs
        (req) => {
          let persisted = new Set<string>()
          try {
            persisted = new Set(seedApprovedRef.current())
          } catch {
            /* failed reads grant nothing */
          }
          for (const key of persisted) approvedToolsRef.current.delete(key)
          return (
            configRef.current.permissionMode === "bypassPermissions" ||
            persisted.has(req.toolName) ||
            persisted.has(approvalKey(req.toolName, req.input)) ||
            approvedToolsRef.current.has(req.toolName) ||
            approvedToolsRef.current.has(approvalKey(req.toolName, req.input)) ||
            commandIsAutoApprovable(req.toolName, req.input)
          )
        }
      ),
    [dispatch, hookRunner]
  )

  const captureExecutionSpec = useCallback(
    (spec: ResolvedAgentExecutionSpec, nativeFileCheckpointing: boolean) => {
      if (executionHandleRef.current) return
      // This TUI session owns the built-in sidecar transport. External ACP
      // sessions already expose their own live controls on AgentSession; binding
      // their frozen spec to this handle would incorrectly route those controls
      // into the built-in sidecar.
      if (spec.runtimeAdapter !== "claude-agent-sdk") return
      const sid =
        spec.identity.sessionId ?? sessionIdRef.current ?? sessionRef.current?.sessionId ?? ""
      checkpointAuthorityRef.current = {
        sessionId: sid,
        mode:
          nativeFileCheckpointing && spec.capabilities.effective.includes("checkpoint")
            ? "native"
            : "local",
      }
      executionHandleRef.current = createAgentExecutionHandle(sid, spec, {
        // TUI session shutdown owns the spawned sidecar lifecycle; reuse it
        // instead of opening a second controller/registry.
        closeSession: async () => {
          const session = sessionRef.current
          if (session) await closeOwnedSession(session)
        },
      })
    },
    [closeOwnedSession]
  )

  const createBoundSession = useCallback(
    (sessionId?: string): AgentSession =>
      attachSessionUi(
        createSession({
          config: configRef.current,
          ...(sessionId ? { sessionId } : {}),
          ...(ephemeral ? { transcriptFs, incognito: true } : {}),
          onResolvedExecutionSpec: captureExecutionSpec,
          fileCheckpoints: true,
        })
      ),
    [attachSessionUi, captureExecutionSpec, createSession, ephemeral, transcriptFs]
  )

  const ensureSession = useCallback((): AgentSession => {
    if (!sessionRef.current) {
      // Bind the session to the app's id (when known) so its transcript file is
      // the one `/export`, `/handoff`, and `/resume` read back. Omitting it let
      // the runner mint a divergent id — `/export` then found no file ("no
      // turns"). The ref is read lazily on creation (never during render), so it
      // reflects the latest `/clear`/`/resume` id.
      sessionRef.current = createBoundSession(sessionIdRef.current ?? undefined)
      // A chat session just began — fire SessionStart so hook scripts can seed
      // context / log the session (Claude Code parity).
      hookRunner.onSessionStart(sessionRef.current.sessionId)
    } else {
      claimWriter?.(sessionRef.current.sessionId)
    }
    return sessionRef.current
  }, [createBoundSession, hookRunner, claimWriter])

  const preparePreviewHost = useCallback(
    async (signal: AbortSignal) => {
      if (signal.aborted) return false
      if (cwdChangeRef.current) await cwdChangeRef.current
      if (signal.aborted) return false
      const session = ensureSession()
      const ready = await session.preparePreviewHost?.(signal)
      return !!ready && !signal.aborted && session === sessionRef.current
    },
    [ensureSession]
  )

  const prepareForSubagent = useCallback(
    async (signal?: AbortSignal) => {
      signal?.throwIfAborted()
      if (cwdChangeRef.current) await cwdChangeRef.current
      signal?.throwIfAborted()
      const session = ensureSession()
      if (!session.prepareForSubagent) {
        const t = createCliTranslator(configRef.current.locale, "cliUiCommon")
        throw new Error(t("manualSubagentUnsupported"))
      }
      await session.prepareForSubagent()
      signal?.throwIfAborted()
    },
    [ensureSession]
  )

  const requestSubagentPermission = useCallback<PermissionResponder>(
    async (request, signal) => {
      try {
        return await gate.responder(request, signal)
      } finally {
        if (signal?.aborted && !gate.isPending())
          dispatch({ type: "OVERLAY_CLOSE", ifKind: "permission" })
      }
    },
    [gate, dispatch]
  )

  const dropSession = useCallback(
    async (preserveCaptureNotice = false) => {
      if (!preserveCaptureNotice) sessionGenerationRef.current += 1
      compactAbortRef.current?.abort()
      compactAbortRef.current = null
      // Abort any in-flight turn FIRST. /clear, /resume, fork, and model/provider/
      // thinking/agent-mode switches all funnel through here and can fire mid-turn
      // (slash commands bypass the busy gate). Killing the sidecar from under a live
      // capture would reject it as a non-abort error → a stray "error" cell landing
      // in the freshly-RESET session. Aborting first routes it through the clean
      // interrupt path before the reset wipes the old cells.
      uiUnsubscribeRef.current?.()
      uiUnsubscribeRef.current = undefined
      runtimeUnsubscribeRef.current?.()
      runtimeUnsubscribeRef.current = undefined
      autonomousBusyRef.current = false
      pendingRuntimeEventsRef.current = []
      abortRef.current?.abort()
      const current = sessionRef.current
      try {
        if (current) {
          // The session is being torn down (/clear, /resume, exit) — fire SessionEnd
          // before closing so hook scripts can flush / summarize.
          hookRunner.onSessionEnd(current.sessionId)
          const handle = executionHandleRef.current
          executionHandleRef.current = null
          try {
            if (handle) await handle.cancel()
          } finally {
            await closeOwnedSession(current)
          }
        }
      } finally {
        if (!current || sessionRef.current === current) sessionRef.current = null
        checkpointAuthorityRef.current = null
        nativeCheckpointsRef.current = []
        nativeCheckpointSeqRef.current = 0
      }
    },
    [closeOwnedSession, hookRunner]
  )

  // ── Workflow Copilot mode ──────────────────────────────────────────────────
  // A dedicated `workflow-editor`-kind session, isolated from the chat session
  // so the copilot's constrained prompt + tools never pollute normal chat. While
  // `copilotTargetRef` is set, `send` routes here.
  const copilotTargetRef = useRef<string | null>(null)

  const ensureCopilotSession = useCallback(
    (workflowId: string): AgentSession => {
      if (!copilotRef.current) {
        copilotRef.current = createSession({
          // `pluginTools` forces the in-tree plugin runtime to load so the
          // workflow-ai `wf_*` tools surface; `workflow:<id>` lets build-options
          // derive the workflow id + inject the live editor-store snapshot.
          config: { ...configRef.current, pluginTools: true },
          sessionId: `workflow:${workflowId}`,
          sessionKind: "workflow-editor",
          ...(ephemeral ? { transcriptFs, incognito: true } : {}),
        })
      }
      return copilotRef.current
    },
    [createSession, ephemeral, transcriptFs]
  )

  const dropCopilotSession = useCallback(
    async (preserveCaptureNotice = false) => {
      if (!preserveCaptureNotice) sessionGenerationRef.current += 1
      // Same rationale as dropSession: abort a live copilot turn before tearing the
      // session down (both turn kinds share `abortRef`).
      abortRef.current?.abort()
      const current = copilotRef.current
      copilotRef.current = null
      if (current) await closeOwnedSession(current)
    },
    [closeOwnedSession]
  )

  const enterCopilot = useCallback(
    (workflowId: string) => {
      if (copilotTargetRef.current !== workflowId && copilotRef.current) {
        // Detach synchronously so even an immediate send cannot reach the old draft.
        void dropCopilotSession().catch((err: unknown) => {
          dispatch({ type: "NOTICE", message: `Could not close previous workflow: ${String(err)}` })
        })
      }
      copilotTargetRef.current = workflowId
      // Auto-approve the copilot's whole (read/propose-only) toolset so wf_* calls
      // never pop a permission overlay — the real consent is the Apply step.
      for (const t of WORKFLOW_COPILOT_ALLOWED_TOOLS) approvedToolsRef.current.add(t)
    },
    [dispatch, dropCopilotSession]
  )

  const exitCopilot = useCallback(async () => {
    copilotTargetRef.current = null
    await dropCopilotSession()
  }, [dropCopilotSession])

  const sendInner = useCallback(
    async (
      prompt: string,
      preparePrompt?: () => Promise<string>,
      messageOrigin?: AgentMessageOrigin
    ) => {
      const controller = new AbortController()
      let copilotTarget: string | null
      // The turn belongs to the conversation it started in. Once a RESET
      // replaces that conversation, nothing the turn still reports (its commit,
      // usage, abort or error) may land in the new one.
      let turnEpoch = conversationEpochRef.current
      const turnDispatch = (action: TuiAction) => {
        if (conversationEpochRef.current === turnEpoch) dispatch(action)
      }
      // Creating the session can throw BEFORE the turn engine's own try/catch —
      // e.g. an unknown `--backend` id, which used to swallow the prompt whole
      // and leave the composer looking like nothing happened.
      let session: AgentSession
      const submittedPrompt = prompt
      try {
        // RESET clears the pending prompt too. Start the turn only once the new
        // session owns the transcript, even if a send arrived during teardown.
        while (cwdChangeRef.current) await cwdChangeRef.current
        if (closingRef.current) return null
        turnEpoch = conversationEpochRef.current
        abortRef.current = controller
        copilotTarget = copilotTargetRef.current
        // Where this turn starts in the persisted conversation, for /rewind and
        // edit-and-resend. Copilot turns write to the workflow's own transcript.
        const boundId = sessionIdRef.current
        const turn =
          copilotTarget || !boundId
            ? undefined
            : persistedUserTurns(resolveHome(process.env, os.homedir()), boundId, transcriptFs)
        turnUserTurnsRef.current = turn ?? 0
        dispatch({
          type: "TURN_START",
          prompt: submittedPrompt,
          ...(turn === undefined ? {} : { turn }),
        })
        if (flushPendingInput) await flushPendingInput()
        controller.signal.throwIfAborted()
        if (preparePrompt) prompt = await preparePrompt()
        controller.signal.throwIfAborted()
        session = copilotTarget ? ensureCopilotSession(copilotTarget) : ensureSession()
      } catch (err) {
        if (abortRef.current === controller) abortRef.current = null
        if (controller.signal.aborted) {
          turnDispatch({ type: "TURN_ABORTED" })
          return null
        }
        const message = err instanceof Error ? err.message : String(err)
        const classified = classifyError({ message })
        turnDispatch({
          type: "TURN_ERROR",
          message,
          title: classified.title,
          ...(classified.hint ? { hint: classified.hint } : {}),
          category: classified.category,
        })
        onLog(turnErrorLog(Date.now(), message, classified.category))
        return null
      }
      // Fire UserPromptSubmit hooks before the turn (observational here).
      onLog(turnLifecycleLog(Date.now(), "started", session.sessionId))
      hookRunner.onPrompt(prompt)
      // Open a rewind checkpoint for this turn (the state before it ran).
      const checkpointSeq =
        !copilotTarget && checkpointAuthorityRef.current?.mode !== "native"
          ? checkpoint.beginTurn(turnUserTurnsRef.current, prompt)
          : undefined
      const turnConfig = configRef.current
      const captureSessionId = sessionIdRef.current
      const captureGeneration = sessionGenerationRef.current
      const backendId = turnConfig.agentBackend ?? "builtin"
      const runId = mintRunId(Date.now(), Math.random())
      const { ok, result, recoverable } = await runTurn({
        session,
        turnStarted: true,
        prompt,
        ...(submittedPrompt !== prompt ? { canonicalPrompt: submittedPrompt } : {}),
        ...(messageOrigin ? { messageOrigin } : {}),
        dispatch: turnDispatch,
        gate: gate.responder,
        // The tool host holds this before authorizing anything, so a call that
        // needs no approval does not run while the user is answering a question
        // about a different one.
        awaitApprovals: () => gate.whenSettled(),
        signal: controller.signal,
        openWorkspaceCapture: () =>
          openWorkerTurnCapture(
            {
              input: {
                taskId: `cli:${session.sessionId}`,
                sessionId: session.sessionId,
                runId,
                agentId: backendId,
                agentKind: backendId === "builtin" ? "in-app" : "external",
                workspaceRoot: turnConfig.cwd,
                base: { kind: "workingState" },
                executionRunId: runId,
                turnId: mintTurnId(runId, 0),
                surface: "cli-tui",
              },
              persist: !ephemeral,
              unavailableReason: cliWorkspaceCaptureUnavailableReason(turnConfig, backendId),
            },
            {
              dataDir:
                process.env.COGNIA_DATA_DIR?.trim() ||
                path.join(resolveHome(process.env, os.homedir()), "worker-data"),
            }
          ),
        stopWorkspaceCaptureExecutor: async () => {
          // A concurrent /clear can already be closing this session. Share its
          // full shutdown promise rather than accepting a second close's early
          // idempotent return as proof the executor has stopped.
          if (copilotTarget && copilotRef.current === session) await dropCopilotSession(true)
          else if (!copilotTarget && sessionRef.current === session) await dropSession(true)
          else await closeOwnedSession(session)
        },
        onWorkspaceCapture: (receipt) => {
          if (
            sessionGenerationRef.current !== captureGeneration ||
            sessionIdRef.current !== captureSessionId ||
            configRef.current.cwd !== turnConfig.cwd ||
            (configRef.current.agentBackend ?? "builtin") !== backendId
          )
            return
          const t = createCliTranslator(turnConfig.locale, "cliUiCommon")
          dispatch({
            type: "NOTICE",
            message: receipt.available
              ? t("workspaceCaptureAvailable", {
                  runId: receipt.runId,
                  workspaceRoot: receipt.workspaceRoot,
                })
              : t("workspaceCaptureUnavailable", {
                  reason: t(`workspaceCaptureReasons.${receipt.reason}`),
                }),
            // A narrow terminal gets one short line, so the receipt's run id and
            // workspace path do not push the reply itself off the screen.
            compactMessage: receipt.available
              ? t("workspaceCaptureAvailableCompact")
              : t(`workspaceCaptureReasons.${receipt.reason}`),
          })
          if (
            !receipt.available &&
            receipt.reason === "capture-failed" &&
            receipt.runId &&
            receipt.workspaceRoot
          )
            dispatch({
              type: "NOTICE",
              message: t("workspaceCaptureRecoveryHint", {
                runId: receipt.runId,
                workspaceRoot: receipt.workspaceRoot,
              }),
              compactMessage: t("workspaceCaptureRecoveryHintCompact"),
            })
        },
        // Interactive turns impose NO wall-clock cap. A live agentic turn can
        // legitimately run for many minutes (long thinking, many tool legs) and
        // must not be killed mid-progress. The idle watchdog
        // (`streamIdleTimeoutMs`, paused during tool exec / approvals) catches a
        // genuinely stalled provider stream, and the per-tool execution deadline
        // (`toolExecutionTimeoutMs`) catches a hung tool — together they bound
        // the turn without the 5-minute wall-clock that `run-and-capture`
        // defaults to for headless/connector runs. `0` disables that wall-clock.
        timeoutMs: 0,
        hooks: hookRunner,
        onToolCall: (toolName, input) => {
          if (checkpointAuthorityRef.current?.mode !== "native") {
            checkpoint.onToolCall(toolName, input)
          }
        },
        onCanonicalEnvelope: (envelope) => {
          if (
            checkpointAuthorityRef.current?.mode !== "native" ||
            envelope.event.kind !== "user-replay"
          ) {
            return
          }
          const messageId = envelope.event.messageId
          if (nativeCheckpointsRef.current.some((entry) => entry.messageId === messageId)) return
          nativeCheckpointsRef.current.unshift({
            seq: nativeCheckpointSeqRef.current++,
            messageId,
            label: envelope.event.preview?.trim() || prompt,
            ts: Date.parse(envelope.timestamp),
            userTurns: turnUserTurnsRef.current,
          })
        },
        showActiveSkills: configRef.current.showActiveSkills,
        onEnvelopeGap: () => {
          const handle = executionHandleRef.current
          if (handle) void handle.reinitialize().catch(() => undefined)
        },
      })
      // Commit once all of the turn's pre-mutation frames have arrived. Exit
      // unmounts the UI before async session cleanup, so waiting for the next
      // prompt loses the final turn's in-memory metadata.
      if (!copilotTarget) checkpoint.commit()
      if (ok && checkpointSeq !== undefined && session.lastTurnId) {
        const turns = checkpointTurnsRef.current.get(session) ?? new Map<number, string>()
        turns.set(checkpointSeq, session.lastTurnId)
        checkpointTurnsRef.current.set(session, turns)
      }
      abortRef.current = null
      if (!ok) {
        onLog(turnLifecycleLog(Date.now(), "interrupted", session.sessionId))
        // Always clear any orphaned gate resolver from the failed turn.
        gate.reset()
        // Capture can retire an executor whose failure arrived before a proven
        // terminal drain. Announce that context reset unless a user command
        // already replaced the session while teardown was pending.
        if (!recoverable && sessionGenerationRef.current === captureGeneration) {
          // Dropping the session restarts the agent with an EMPTY history while
          // the transcript above still shows the whole conversation. Say so, in a
          // permanent cell — a toast scrolls away and the user would keep asking
          // follow-ups the agent can no longer see.
          turnDispatch({ type: "NOTICE", message: sessionRestartNotice(configRef.current) })
          if (copilotTarget) await dropCopilotSession()
          else await dropSession()
        }
        return null
      }
      onLog(turnLifecycleLog(Date.now(), "completed", session.sessionId))
      // Hand the captured reply (text + usage) back so a self-driving caller
      // (`/goal`, `/loop`) can feed it to a turn-driver. Plain chat ignores it.
      return result ?? null
    },
    [
      dispatch,
      ensureSession,
      ensureCopilotSession,
      gate,
      dropSession,
      dropCopilotSession,
      closeOwnedSession,
      hookRunner,
      checkpoint,
      ephemeral,
      transcriptFs,
      flushPendingInput,
      onLog,
    ]
  )

  const sendInFlight = useCallback(
    () => historyBusyRef.current || sendInFlightCountRef.current > 0 || autonomousBusyRef.current,
    []
  )

  const send = useCallback(
    (prompt: string, preparePrompt?: () => Promise<string>, messageOrigin?: AgentMessageOrigin) => {
      if (closingRef.current || historyBusyRef.current) return Promise.resolve(null)
      redoRef.current = null
      sendInFlightCountRef.current += 1
      // A send queued behind a running turn was meant for the conversation on
      // screen now. If /clear, /resume, /cd or a cut replaces it first, the
      // send is dropped (resolves null, as an unsent turn) instead of running
      // in whatever conversation is current when its turn comes.
      const epoch = conversationEpochRef.current
      const chained =
        sendInFlightCountRef.current === 1
          ? // Idle: call `sendInner` directly so TURN_START still dispatches
            // synchronously in this tick, exactly as an unchained send did.
            sendInner(prompt, preparePrompt, messageOrigin)
          : sendChainRef.current.then(() =>
              closingRef.current || conversationEpochRef.current !== epoch
                ? null
                : sendInner(prompt, preparePrompt, messageOrigin)
            )
      // A failed turn must not wedge every send chained behind it.
      sendChainRef.current = chained.catch(() => undefined)
      return chained.finally(() => {
        sendInFlightCountRef.current -= 1
        if (sendInFlightCountRef.current === 0) {
          const pending = pendingRuntimeEventsRef.current.splice(0)
          pending.forEach(dispatchRuntimeEnvelope)
          if (!closingRef.current) onSettledRef.current?.()
        }
      })
    },
    [sendInner, dispatchRuntimeEnvelope]
  )

  const abort = useCallback(() => {
    abortRef.current?.abort()
    if (autonomousBusyRef.current) void sessionRef.current?.cancel?.().catch(() => undefined)
  }, [])

  const resolvePermission = useCallback(
    (decision: CapturePermissionDecision) => {
      // Capture the head request BEFORE resolving (which pops it) so a denial can
      // be attributed to its tool for the PermissionDenied hook.
      const head = gate.peek()
      if (head?.suppressAlwaysAllowRule && decision.decision === "allow_always")
        decision = { ...decision, decision: "allow" }
      gate.resolve(decision)
      if (decision.decision === "deny" && head) {
        hookRunner.onPermissionDenied(head.toolName, decision.message)
      }
      // `gate.resolve` re-opens the overlay (via the `onRequest` dispatch) for the
      // next queued request when a batch of parallel tool calls is awaiting
      // approval. Only close the overlay once the queue has fully drained —
      // closing unconditionally would hide the next ask and hang those tools.
      if (!gate.isPending()) dispatch({ type: "OVERLAY_CLOSE" })
    },
    [dispatch, gate, hookRunner]
  )

  const denyPendingPermissions = useCallback(
    (message: string) => {
      // Attribute each denial to its tool before the queue is emptied, so the
      // PermissionDenied hooks fire with the same detail a manual "Deny" gives.
      const head = gate.peek()
      const denied = gate.denyAll(message)
      if (head) hookRunner.onPermissionDenied(head.toolName, message)
      return denied
    },
    [gate, hookRunner]
  )

  const rememberApproval = useCallback(
    (toolName: string) => {
      try {
        if (new Set(seedApproved()).has(toolName)) return
      } catch {
        /* preserve an explicit session grant if persistence is unavailable */
      }
      approvedToolsRef.current.add(toolName)
    },
    [seedApproved]
  )

  const clear = useCallback(
    async (newSessionId: string) => {
      await dropSession()
      sessionIdRef.current = newSessionId
      dispatch({ type: "RESET", sessionId: newSessionId })
    },
    [dispatch, dropSession]
  )

  const supportsResume = supportsFeature(capabilities, "resume")
  const resume = useCallback(
    async (sessionId: string, cells: Cell[]) => {
      await dropSession()
      // Adopt the prior session id so further turns append to its transcript;
      // its past cells are restored to the view (a fresh sidecar — model
      // context re-injection is the separate `resume` command's job). The id is
      // bound only once its session exists: a creation that throws leaves the
      // next send on the session still on screen.
      const session = createBoundSession(sessionId)
      sessionIdRef.current = sessionId
      sessionRef.current = session
      dispatch({ type: "RESET", sessionId })
      dispatch({ type: "LOAD_CELLS", cells })
      // On an external backend the transcript coming back does NOT mean the
      // agent has it — say so unless the agent's own session was resumed.
      const notice = resumeContinuityNotice(
        resolveHome(process.env, os.homedir()),
        sessionId,
        configRef.current.agentBackend,
        supportsResume,
        transcriptFs,
        cells.some((cell) => cell.kind === "user" || cell.kind === "assistant"),
        configRef.current.locale
      )
      if (notice) dispatch({ type: "NOTICE", message: notice })
    },
    [createBoundSession, dispatch, dropSession, supportsResume, transcriptFs]
  )

  const switchModel = useCallback(
    async (model: string) => {
      dispatch({ type: "SET_MODEL", model })
      // An external agent can usually switch the model of a LIVE session in
      // place, which keeps the thread — dropping it would throw away the
      // conversation just to change a setting. Only when there is nothing live
      // to switch (or the agent has no model selection) do we fall back to the
      // built-in contract below.
      const session = sessionRef.current
      const handle = executionHandleRef.current
      if (handle && session?.isLive?.()) {
        try {
          await handle.setModel(model)
          return
        } catch (error) {
          if (!(error instanceof FrozenModelBindingError)) throw error
        }
      }
      if (session?.setModel && (await session.setModel(model))) return
      // Options resolve lazily and are cached per session; recreate so the new
      // model takes effect on the next turn.
      await dropSession()
    },
    [dispatch, dropSession]
  )

  const listModels = useCallback(async (): Promise<AgentModelOption[]> => {
    if (cwdChangeRef.current) await cwdChangeRef.current
    const session = ensureSession()
    return (await session.listModels?.()) ?? []
  }, [ensureSession])

  const listThinkingLevels = useCallback(async (): Promise<EffortTier[] | null> => {
    if (cwdChangeRef.current) await cwdChangeRef.current
    // ensureSession, not sessionRef: an ACP agent can only answer once a
    // session exists, and creating it is the same contract listModels follows.
    const session = ensureSession()
    return (await session.listThinkingLevels?.()) ?? null
  }, [ensureSession])

  const applyThinkingLevel = useCallback(
    async (level: ThinkingLevel): Promise<string | undefined> => {
      // sessionRef, deliberately: a pick with nothing live still applies on the
      // next turn, so this must not spawn a session just to write to it.
      return sessionRef.current?.setThinkingLevel?.(level)
    },
    []
  )

  const changeCwd = useCallback(
    async (dir: string, workspace?: { config: ResolvedConfig; trusted: boolean }) => {
      if (abortRef.current || cwdChangeRef.current) {
        throw new Error(
          createCliTranslator(configRef.current.locale, "cliUiSettings")("workspaceBusy")
        )
      }
      const pending = (async () => {
        await Promise.all([dropSession(), dropCopilotSession()])
        // The next send may happen before React renders SET_CWD.
        const home = resolveHome(process.env, os.homedir())
        const trusted = workspace?.trusted ?? isTrusted(home, dir)
        const project =
          workspace?.config ?? resolveWorkspaceConfig(home, dir, configRef.current, trusted)
        const modeModel = trusted
          ? await selectedModeModel(project.agentMode, { cwd: dir, home })
          : undefined
        configRef.current = withModeModel(project, modeModel)
        approvedToolsRef.current = new Set()
        // A workspace switch starts a new session there: the conversation so
        // far belongs to the old workspace and stays in /sessions.
        const sessionId = mintId()
        sessionIdRef.current = sessionId
        dispatch({ type: "RESET", sessionId })
        dispatch({ type: "SET_CWD", config: project, modeModel, trusted })
      })()
      cwdChangeRef.current = pending
      try {
        await pending
      } finally {
        cwdChangeRef.current = null
      }
    },
    [dispatch, dropSession, dropCopilotSession, mintId]
  )

  const switchMode = useCallback(
    async (mode: PermissionMode) => {
      const session = sessionRef.current
      if (session?.setPermissionMode && executionHandleRef.current && !session.isLive?.()) {
        // Keep the native transcript and apply the new mode on resume.
        await session.setPermissionMode(mode)
        configRef.current = { ...configRef.current, permissionMode: mode }
        dispatch({ type: "SET_MODE", mode })
        return
      }
      if (!session?.isLive?.()) {
        // A manual child may have prepared and cached the parent's options
        // without starting a parent runtime session yet.
        if (session) await dropSession()
        configRef.current = { ...configRef.current, permissionMode: mode }
        dispatch({ type: "SET_MODE", mode })
        return
      }
      try {
        const handle = executionHandleRef.current
        let inForce: PermissionMode = mode
        if (session.setPermissionMode) {
          // The session also retains the acknowledged mode for later turns.
          const applied = await session.setPermissionMode(mode)
          if (applied === null) {
            dispatch({
              type: "NOTICE",
              message: `${mode} takes effect on your next message — this agent cannot change its permission mode while it is running, so its context restarts.`,
            })
          } else inForce = applied
        } else if (handle) {
          inForce = await handle.setPermissionMode(mode)
        } else {
          throw new Error("The runtime cannot change permission mode")
        }
        if (inForce !== mode) {
          dispatch({
            type: "NOTICE",
            message: `The agent put ${inForce} in force instead of ${mode}.`,
          })
        }
        // Never present a rejected or merely-written control frame as effective.
        dispatch({ type: "SET_MODE", mode: inForce })
      } catch (error) {
        dispatch({
          type: "NOTICE",
          message: `Permission mode unchanged: ${error instanceof Error ? error.message : String(error)}`,
        })
      }
    },
    [dispatch, dropSession]
  )

  const switchThinking = useCallback(
    async (level: ThinkingLevel, pluginTools?: boolean) => {
      // `pluginTools` rides along for the `"ultracode"` tier (couples the
      // dynamic-workflow plugin tools); omitted ⇒ the reducer leaves it alone.
      dispatch({
        type: "SET_THINKING",
        level,
        ...(pluginTools !== undefined ? { pluginTools } : {}),
      })
      // Effort + pluginTools are folded into SendOptions, which resolve lazily
      // and are cached per session — recreate so the change takes effect next turn.
      await dropSession()
    },
    [dispatch, dropSession]
  )

  // A new backend must never inherit the previous provider's restore snapshot.
  // Update the refs before React paints and fence sends until teardown finishes.
  const switchIdentity = useCallback(
    async (patch: { provider: string; model?: string } | { agentBackend: string }) => {
      const previous = cwdChangeRef.current
      const pending = (async () => {
        if (previous) await previous
        const workflowId = copilotTargetRef.current
        copilotTargetRef.current = null
        await Promise.all([dropSession(), dropCopilotSession()])
        if (workflowId) {
          const { copilotExit } = await import("../runtime/workflow-copilot-controller")
          await copilotExit(workflowId, { dispatch })
        }
        const fresh = "agentBackend" in patch || configRef.current.provider !== patch.provider
        const next = { ...configRef.current, model: undefined, ...patch }
        configRef.current = { ...next, model: next.model ?? resolveBackendModel(next) }
        if (fresh) {
          const sessionId = mintId()
          sessionIdRef.current = sessionId
          dispatch({ type: "RESET", sessionId })
        }
        if ("provider" in patch) {
          dispatch({ type: "SET_PROVIDER", provider: patch.provider })
          if (patch.model) dispatch({ type: "SET_MODEL", model: patch.model })
          if (fresh)
            dispatch({
              type: "NOTICE",
              message: `Started a new session with ${patch.provider}. Previous messages are in /sessions.`,
            })
        } else {
          dispatch({ type: "SET_BACKEND", backend: patch.agentBackend })
        }
      })()
      cwdChangeRef.current = pending
      try {
        await pending
      } finally {
        if (cwdChangeRef.current === pending) cwdChangeRef.current = null
      }
    },
    [dispatch, dropSession, dropCopilotSession, mintId]
  )

  const switchProvider = useCallback(
    (provider: string, model?: string) => switchIdentity({ provider, model }),
    [switchIdentity]
  )

  const switchBackend = useCallback(
    (backend: string) => switchIdentity({ agentBackend: backend }),
    [switchIdentity]
  )

  const switchAgentMode = useCallback(
    async (modeId: string, modeModel?: string) => {
      configRef.current = withModeModel({ ...configRef.current, agentMode: modeId }, modeModel)
      dispatch({ type: "SET_AGENT_MODE", modeId, modeModel })
      // A mode folds into resolved SendOptions (system prompt append, tool
      // allow-list, model override, permission ruleset) — all resolved lazily
      // and cached per session. Recreate so the switch takes effect next turn.
      await dropSession()
    },
    [dispatch, dropSession]
  )

  const reloadHooks = useCallback(async () => {
    if (abortRef.current || cwdChangeRef.current)
      throw new Error(createCliTranslator(configRef.current.locale, "cliUiHooks")("data.busy"))
    const pending = Promise.allSettled([dropSession(), dropCopilotSession()]).then((results) => {
      const failure = results.find((result) => result.status === "rejected")
      if (failure?.status === "rejected") throw failure.reason
      hooksRef.current = hooksFactoryRef.current()
    })
    cwdChangeRef.current = pending
    try {
      await pending
    } finally {
      cwdChangeRef.current = null
    }
  }, [dropSession, dropCopilotSession])

  const invalidate = useCallback((patch?: Partial<ResolvedConfig>) => {
    if (patch) configRef.current = { ...configRef.current, ...patch }
    sessionRef.current?.invalidateOptions?.(patch)
    copilotRef.current?.invalidateOptions?.(patch ? { ...patch, pluginTools: true } : undefined)
  }, [])

  const compact = useCallback(
    async (focus?: string, fromCheckpoint?: number) => {
      const session = sessionRef.current
      let fromTurnId: string | undefined
      if (fromCheckpoint !== undefined) {
        const t = createCliTranslator(configRef.current.locale, "cliUiContext")
        if (sendInFlight() || compactAbortRef.current) {
          dispatch({ type: "NOTICE", message: t("range.busy"), severity: "warn" })
          return
        }
        if (
          session?.isLive?.() &&
          isBuiltinBackend(configRef.current.agentBackend) &&
          checkpointAuthorityRef.current?.mode !== "native" &&
          checkpoint.list().filter((cp) => cp.seq === fromCheckpoint && !cp.detached).length === 1
        ) {
          fromTurnId = checkpointTurnsRef.current.get(session)?.get(fromCheckpoint)
        }
        if (!fromTurnId) {
          dispatch({ type: "NOTICE", message: t("range.unavailable"), severity: "warn" })
          return
        }
      }
      // Manual compaction targets a session the sidecar already knows by id —
      // i.e. one that has spawned (≥1 turn). Before that there is nothing to
      // compact, so guide the user instead of sending a control message for an
      // unknown session.
      if (!session?.isLive?.()) {
        if (session && executionHandleRef.current) {
          await send(focus?.trim() ? "/compact " + focus.trim() : "/compact")
          return
        }
        dispatch({ type: "NOTICE", message: "Nothing to compact yet — send a message first." })
        return
      }
      if (!isBuiltinBackend(configRef.current.agentBackend)) {
        try {
          if (!session.compact) throw new Error("This backend cannot compact a session.")
          await session.compact(focus)
          if (sessionRef.current === session) {
            dispatch({ type: "NOTICE", message: "Context compaction requested." })
          }
        } catch (error) {
          if (sessionRef.current === session) {
            dispatch({
              type: "NOTICE",
              message: `Compaction failed: ${error instanceof Error ? error.message : String(error)}`,
            })
          }
        }
        return
      }
      compactAbortRef.current?.abort()
      const controller = new AbortController()
      compactAbortRef.current = controller
      try {
        const boundHandle = executionHandleRef.current
        await runManualCompact({
          signal: controller.signal,
          sessionId: session.sessionId,
          focus,
          subscribe: subscribeSidecar,
          compact: (sessionId, compactFocus) => {
            const dispatchCompact = () => {
              if (controller.signal.aborted || sessionRef.current !== session) {
                return Promise.resolve()
              }
              if (fromTurnId) {
                if (
                  boundHandle &&
                  !boundHandle.spec.capabilities.effective.includes("compaction")
                ) {
                  throw new Error(
                    createCliTranslator(
                      configRef.current.locale,
                      "cliUiContext"
                    )("range.unavailable")
                  )
                }
                return requestCompact(sessionId, compactFocus, fromTurnId)
              }
              return boundHandle
                ? boundHandle.compact(compactFocus)
                : requestCompact(sessionId, compactFocus)
            }
            const assertVisibility = session.assertPersonalControlVisibility
            return assertVisibility ? assertVisibility().then(dispatchCompact) : dispatchCompact()
          },
          // Reuse the capture→reducer mapping so the boundary renders exactly like
          // an in-turn (auto) compaction.
          emit: (event) => {
            for (const action of captureEventToActions(event)) dispatch(action)
          },
          onNotice: (message) => dispatch({ type: "NOTICE", message }),
        })
      } finally {
        if (compactAbortRef.current === controller) compactAbortRef.current = null
      }
    },
    [dispatch, requestCompact, subscribeSidecar, send, sendInFlight, checkpoint]
  )

  const stopTask = useCallback(async (taskId: string): Promise<boolean> => {
    const handle = executionHandleRef.current
    if (!handle) return false
    await handle.stopTask(taskId)
    return true
  }, [])

  const listCheckpoints = useCallback((): RewindCheckpoint[] => {
    if (checkpointAuthorityRef.current?.mode === "native") {
      return nativeCheckpointsRef.current.map((cp) => ({
        seq: cp.seq,
        label: cp.label,
        ts: cp.ts,
        fileCount: 0,
        filesOnly: false,
      }))
    }
    return checkpoint.list().map((cp) => ({
      seq: cp.seq,
      label: cp.label,
      ts: cp.ts,
      fileCount: cp.files.length,
      filesOnly: cp.detached === true,
    }))
  }, [checkpoint])

  /**
   * Cut the conversation to its first `userTurns` persisted user entries: drop
   * the live session, cut the transcript, re-mint the session under the same id
   * (so the model forgets the dropped turns) and show what was kept. The dropped
   * turns' checkpoints stay on disk, detached, so their file changes can still be
   * undone. Bound to the session id rather than the live session: a model or
   * mode switch leaves nothing live until the next turn.
   */
  /** Say why the conversation cannot be cut back to `userTurns` here. */
  const refuseCut = useCallback(() => {
    const t = createCliTranslator(configRef.current.locale, "cliUiRewind")
    dispatch({ type: "NOTICE", message: t("nativeCutUnavailable"), severity: "warn" })
  }, [dispatch])

  /** Whether the conversation can be cut back to `userTurns`; says why not. */
  const cuttable = useCallback(
    (sid: string, userTurns: number): boolean => {
      const home = resolveHome(process.env, os.homedir())
      if (conversationCuttable(home, sid, userTurns, transcriptFs)) return true
      refuseCut()
      return false
    },
    [refuseCut, transcriptFs]
  )

  /**
   * Cut the conversation back to `userTurns` persisted user turns: the
   * transcript, the model's own record of it (`cutTranscript`) and the view.
   */
  const cutAt = useCallback(
    async (sid: string, userTurns: number, cells: Cell[]): Promise<boolean> => {
      if (!cuttable(sid, userTurns)) return false
      const home = resolveHome(process.env, os.homedir())
      await dropSession()
      clearExternalLink(home, sid, transcriptFs)
      const kept = cutConversation(
        home,
        sid,
        userTurns,
        cells,
        {
          t: createCliTranslator(configRef.current.locale, "cliUiReplay"),
          collapseTools: configRef.current.render?.collapseToolsByDefault !== false,
        },
        transcriptFs
      )
      if (kept) checkpoint.store.detachFrom(sid, userTurns)
      sessionRef.current = createBoundSession(sid)
      dispatch({ type: "RESET", sessionId: sid })
      dispatch({ type: "LOAD_CELLS", cells: kept ?? cells })
      if (!kept) refuseCut()
      return kept !== null
    },
    [checkpoint, createBoundSession, cuttable, dispatch, dropSession, refuseCut, transcriptFs]
  )

  const forkConversationAt = useCallback(
    async (index: number, cells: Cell[]): Promise<boolean> => {
      const t = createCliTranslator(configRef.current.locale, "cliUiRewind")
      const sid = sessionIdRef.current
      const target = cells[index]
      if (!sid || target?.kind !== "user" || target.turn === undefined) {
        dispatch({ type: "NOTICE", message: t("editUnavailable"), severity: "warn" })
        return false
      }
      return cutAt(sid, target.turn, cells)
    },
    [cutAt, dispatch]
  )

  /** Say which paths a files rewind left as they are, and why. */
  const reportNotRestored = useCallback(
    (notRestored: NotRestored[]) => {
      if (notRestored.length === 0) return
      const t = createCliTranslator(configRef.current.locale, "cliUiRewind")
      const paths = notRestored
        .map((entry) =>
          t("notRestoredEntry", {
            path: entry.absPath,
            reason: t(`reasons.${entry.reason}`, { detail: entry.detail ?? "" }),
          })
        )
        .join(", ")
      dispatch({ type: "NOTICE", message: t("notRestored", { paths }), severity: "warn" })
    },
    [dispatch]
  )

  const historySessionId = useCallback(
    () => sessionIdRef.current ?? sessionRef.current?.sessionId,
    []
  )
  const rewind = useCallback(
    async (seq: number, scope: RewindScope, cells: Cell[]) => {
      const t = createCliTranslator(configRef.current.locale, "cliUiRewind")
      const notice = (message: string, severity?: "warn") =>
        dispatch({ type: "NOTICE", message, ...(severity ? { severity } : {}) })
      if (sendInFlight()) {
        notice(t("busy"), "warn")
        return
      }
      const sid = historySessionId()
      const native =
        checkpointAuthorityRef.current?.mode === "native" ? nativeCheckpointsRef.current : undefined
      const checkpoints = checkpoint.list()
      const matches = (native ?? checkpoints).filter((c) => c.seq === seq)
      const cp = matches[0]
      if (!cp || !sid) {
        notice(t("notFound", { seq }), "warn")
        return
      }
      if (matches.length > 1) {
        notice(t("ambiguous", { seq, count: matches.length }), "warn")
        return
      }
      if ("detached" in cp && cp.detached && scope !== "files") {
        notice(t("detached", { seq }), "warn")
        return
      }
      if (scope !== "files" && !cuttable(sid, cp.userTurns)) return
      historyBusyRef.current = true
      try {
        const home = resolveHome(process.env, os.homedir())
        const targets: string[] = []
        const handle = executionHandleRef.current
        if (scope !== "conversation" && "messageId" in cp) {
          if (!handle) {
            notice(t("nativeUnavailable"), "warn")
            return
          }
          const preview = await handle.rewindFiles(cp.messageId, { dryRun: true })
          if (preview.status !== "ready") {
            notice(preview.reason || t("nativeFailed"), "warn")
            return
          }
          if (handle !== executionHandleRef.current || sid !== historySessionId()) return
          // Without the names there is nothing to save for /redo.
          if (!preview.paths) {
            notice(t("redoCapture", { paths: "" }).trim(), "warn")
            return
          }
          for (const file of preview.paths) targets.push(path.resolve(configRef.current.cwd, file))
        }
        for (const entry of checkpoints) {
          if (!native && scope !== "conversation" && entry.seq >= seq) {
            for (const file of entry.files) targets.push(file.absPath)
          }
          const drop = !native && scope === "both" && entry.seq >= seq
          if (drop || (scope !== "files" && entry.userTurns >= cp.userTurns && !entry.detached)) {
            targets.push(...checkpointRecordPaths(home, sid, entry, drop))
          }
        }
        const files = prepareRedoFiles(home, checkpoint.fs ?? realCheckpointFs, targets)
        if (files.skipped.length) {
          notice(t("redoCapture", { paths: files.skipped.join(", ") }), "warn")
          return
        }
        const conversation =
          scope === "files" ? undefined : prepareConversationRedo(home, sid, transcriptFs, cells)
        let report
        if (scope !== "conversation") {
          if ("messageId" in cp) {
            const result = await handle!.rewindFiles(cp.messageId, { dryRun: false })
            if (result.status !== "ready") {
              notice(result.reason || t("nativeFailed"), "warn")
              return
            }
            if (handle !== executionHandleRef.current || sid !== historySessionId()) return
          } else {
            report = checkpoint.store.rewindFiles(sid, seq)
          }
        }
        // Keep recoverable shadows if a file could not be put back.
        const retained = report?.notRestored.some(canRetryRestore) === true
        if (!native && scope === "both" && !retained) checkpoint.store.dropFrom(sid, seq)
        if (conversation && !(await cutAt(sid, cp.userTurns, cells))) return
        if (sid !== historySessionId()) return
        redoRef.current = {
          sid,
          seq,
          files: files.finish(),
          conversation: conversation?.(),
          native,
        }
        notice(t(`rewound.${scope}`, { seq, label: cp.label }))
        notice(t("redoHint"))
        if (report) reportNotRestored(report.notRestored)
        if (retained) notice(t("backupsKept", { seq }))
      } catch (error) {
        notice(
          t("redoFailed", { detail: error instanceof Error ? error.message : String(error) }),
          "warn"
        )
      } finally {
        historyBusyRef.current = false
      }
    },
    [
      checkpoint,
      cutAt,
      cuttable,
      dispatch,
      reportNotRestored,
      sendInFlight,
      transcriptFs,
      historySessionId,
    ]
  )

  const redo = useCallback(async () => {
    const t = createCliTranslator(configRef.current.locale, "cliUiRewind")
    const warn = (message: string) => dispatch({ type: "NOTICE", message, severity: "warn" })
    if (sendInFlight()) {
      warn(t("redoBusy"))
      return
    }
    const pending = redoRef.current
    if (!pending || pending.sid !== historySessionId()) {
      warn(t("redoEmpty"))
      return
    }
    const { files, conversation, sid, seq, native } = pending
    historyBusyRef.current = true
    try {
      if (conversation) await dropSession()
      if (redoRef.current !== pending || sid !== historySessionId()) return
      const changed = [...files.conflicts(), ...(conversation?.conflicts() ?? [])]
      if (changed.length) {
        warn(t("redoConflict", { paths: changed.join(", ") }))
        return
      }
      const report = files.restore()
      if (report.notRestored.length) {
        reportNotRestored(report.notRestored)
        return
      }
      conversation?.restore()
      redoRef.current = null
      if (conversation) {
        dispatch({ type: "RESET", sessionId: sid })
        dispatch({ type: "LOAD_CELLS", cells: conversation.cells })
        sessionRef.current = createBoundSession(sid)
        if (native) {
          nativeCheckpointsRef.current = native
          nativeCheckpointSeqRef.current = (native[0]?.seq ?? -1) + 1
          checkpointAuthorityRef.current = { sessionId: sid, mode: "native" }
        }
      }
      dispatch({ type: "NOTICE", message: t("redoDone", { seq }) })
    } catch (error) {
      warn(t("redoFailed", { detail: error instanceof Error ? error.message : String(error) }))
    } finally {
      historyBusyRef.current = false
    }
  }, [createBoundSession, dispatch, dropSession, reportNotRestored, sendInFlight, historySessionId])

  const listPatchRecoveries = useCallback(async (): Promise<PatchPartialRecoverySummary[]> => {
    const sid = sessionRef.current?.sessionId ?? sessionIdRef.current
    if (!sid) return []
    try {
      const response = await controlSession<{ recoveries?: PatchPartialRecoverySummary[] }>(
        sid,
        "rewindFiles",
        { patchRecovery: "list" }
      )
      return Array.isArray(response?.recoveries) ? response.recoveries : []
    } catch {
      return []
    }
  }, [controlSession])

  const recoverPartialPatch = useCallback(
    async (recoveryId: string): Promise<void> => {
      const t = createCliTranslator(configRef.current.locale, "cliUiRewind")
      const sid = sessionRef.current?.sessionId ?? sessionIdRef.current
      if (!sid) {
        dispatch({ type: "NOTICE", message: t("patchNoSession") })
        return
      }
      try {
        const result = await controlSession<PatchPartialRestoreResult>(sid, "rewindFiles", {
          patchRecovery: "restore",
          recoveryId,
        })
        const restored = Array.isArray(result?.restored) ? result.restored : []
        const conflicts = Array.isArray(result?.conflicts) ? result.conflicts : []
        const errors = Array.isArray(result?.errors) ? result.errors : []
        if (restored.length > 0) {
          dispatch({
            type: "NOTICE",
            message: t("patchRestored", { count: restored.length, id: recoveryId }),
          })
        } else if (conflicts.length === 0 && errors.length === 0) {
          dispatch({ type: "NOTICE", message: t("patchEmpty", { id: recoveryId }) })
        }
        const notRestored = [...conflicts, ...errors].map((entry) =>
          t("notRestoredEntry", { path: entry.path, reason: entry.reason })
        )
        if (notRestored.length > 0) {
          dispatch({
            type: "NOTICE",
            message: t("notRestored", { paths: notRestored.join(", ") }),
          })
        }
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err)
        dispatch({ type: "NOTICE", message: t("patchFailed", { id: recoveryId, reason }) })
      }
    },
    [controlSession, dispatch]
  )

  const close = useCallback(async () => {
    closingRef.current = true
    abort()
    gate.reset()
    // Keep the sidecar alive for the interrupt terminal snapshot and durable
    // transcript. Queued sends are fenced above and cannot start during drain.
    await sendChainRef.current
    await dropSession()
    await dropCopilotSession()
  }, [abort, gate, dropSession, dropCopilotSession])

  const steer = useCallback(async (text: string): Promise<boolean> => {
    const live = sessionRef.current
    if (!live?.steer) return false
    try {
      await live.steer(text)
      return true
    } catch {
      return false
    }
  }, [])

  const isCurrentPermission = useCallback(
    (request: import("@cognia/agent-config-types").PermissionRequestEvent) =>
      gate.peek() === request,
    [gate]
  )

  return useMemo(
    () => ({
      send,
      sendInFlight,
      steer,
      abort,
      resolvePermission,
      isCurrentPermission,
      denyPendingPermissions,
      rememberApproval,
      clear,
      resume,
      switchModel,
      listModels,
      listThinkingLevels,
      applyThinkingLevel,
      switchMode,
      switchThinking,
      switchProvider,
      switchBackend,
      switchAgentMode,
      changeCwd,
      invalidate,
      prepareForSubagent,
      preparePreviewHost,
      requestSubagentPermission,
      awaitSubagentApprovals: gate.whenSettled,
      reloadHooks,
      compact,
      stopTask,
      listCheckpoints,
      rewind,
      redo,
      listPatchRecoveries,
      recoverPartialPatch,
      forkConversationAt,
      enterCopilot,
      exitCopilot,
      close,
    }),
    [
      send,
      sendInFlight,
      steer,
      abort,
      resolvePermission,
      isCurrentPermission,
      denyPendingPermissions,
      rememberApproval,
      clear,
      resume,
      switchModel,
      listModels,
      listThinkingLevels,
      applyThinkingLevel,
      switchMode,
      switchThinking,
      switchProvider,
      switchBackend,
      switchAgentMode,
      changeCwd,
      invalidate,
      prepareForSubagent,
      preparePreviewHost,
      requestSubagentPermission,
      gate.whenSettled,
      reloadHooks,
      compact,
      stopTask,
      listCheckpoints,
      rewind,
      redo,
      listPatchRecoveries,
      recoverPartialPatch,
      forkConversationAt,
      enterCopilot,
      exitCopilot,
      close,
    ]
  )
}
