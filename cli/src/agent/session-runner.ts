import type { EngineSessionStorage } from "@cognia/agent-config-types"
import {
  sdkOptionsForStorage,
  sdkSessionStorageFromOptions,
} from "@/lib/ai/agent/execution/claude-sdk-options"
import {
  deleteSdkSession as defaultDeleteSdkSession,
  type SdkSessionApiOptions,
} from "@/lib/ai/agent/execution/claude-session-api"
/**
 * Persistent multi-turn agent session — the core behind the interactive TUI.
 *
 * Unlike `runHeadlessTurn` (bootstrap → one turn → shutdown), this bootstraps
 * the sidecar ONCE and keeps it alive, so every `send()` reuses the same
 * `sessionId`. The sidecar keeps that SDK session open (it `pushUserMessage`s
 * follow-ups), so context accumulates in-process across turns — exactly the
 * desktop chat behaviour, reused unchanged.
 *
 * Collaborators are injected so the multi-turn orchestration unit-tests without
 * a live sidecar or model.
 */

import os from "node:os"

import { type BuildOptionsContext } from "@/lib/claude/build-options"
import type { runAndCaptureAssistantReply } from "@/lib/ai/agent/execution/run-and-capture"
import {
  type CaptureStreamEvent,
  RunAndCaptureError,
  type RunAndCapturePartial,
  type RunAndCaptureResult,
} from "@/lib/ai/agent/execution/capture-types"
import {
  closeSession as defaultCloseSession,
  setSessionMode as defaultSetSessionMode,
} from "@/lib/ai/agent/execution/sidecar-client"
import type { SendOptions } from "@cognia/agent-config-types"
import { applyMessageOrigin, type AgentMessageOrigin } from "@cognia/agent-contracts/message-origin"
import { runtimeSurfaceDigest } from "@cognia/agent-contracts/session-operations"
import type { AgentEventEnvelope } from "@cognia/agent-config-types/agent-execution"
import type { ResolvedAgentExecutionSpec } from "@cognia/agent-config-types/agent-execution"
import type { AgentCompositionSelectionV1 } from "@cognia/agent-config-types/agent-composition"

/** A concrete permission mode value (excludes `undefined`). */
type PermissionModeValue = NonNullable<SendOptions["permissionMode"]>

import type { McpServer } from "@cognia/agent-config-types"

import { type BuiltAttachmentContent } from "./attachments/build"
import { resolveHome } from "../config/load"
import { type ResolvedConfig, type ThinkingLevel } from "../config/schema"
import { isTrusted } from "../config/trusted-folders"
import type { EffortTier } from "@/lib/ai/thinking-level"
import type { TuiAction } from "../tui/state/types"
import { loadMcpServers } from "../mcp/load-mcp-config"
import { applyDisabled, readDisabled, readDisabledTools } from "../mcp/mcp-state"
import {
  acquireCliSidecar,
  type CliSidecarLease,
  type SidecarLeaseOptions,
} from "../runtime/shared-sidecar"
import { CliDbSnapshotError } from "../db/bootstrap"
import { subscribePluginToolDispatch } from "../plugin/plugin-tool-dispatch"
import type { UnlistenFn } from "@tauri-apps/api/event"
import { mintSessionId } from "./run"
import { type PermissionResponder } from "./permission-gate"
import { fetchTwinContext as defaultFetchTwinContext } from "../twin/context-client"
import { approvalKey } from "./command-approval"
import { readToolApprovals } from "./tool-approvals"
import {
  appendTranscript,
  createTransientTranscriptFs,
  readTranscript,
  readTranscriptTail,
  writeTranscript,
  type TranscriptFs,
  type TranscriptTail,
} from "./transcript"
import {
  captureCliReply,
  createTurnHistory,
  prepareCliPersonalHistory,
  rebuildCliPersonalHistory,
} from "./personal-history"
import {
  CLI_AUTO_APPROVED_TOOLS,
  withCliAutoApprovedTools,
  withCliDisabledMcpTools,
} from "./tool-suppression"
import { type AgentSummary } from "./discover-agents"
import type { AgentModeConfig } from "@cognia/plugin-contract/types/agent/agent-mode"
import type { TraceContext } from "@/types/agent-trace/trace-context"
import { toTraceparent } from "@/lib/agent-trace/trace-context"
import { unlessAborted } from "@/lib/utils/abort"
import { clearCliSubagentContext } from "./subagent-dispatch"
import { cancelSessionCliBackgroundRuns } from "./subagent-background-tasks"
import { makeConfiguredCliPluginToolHandle } from "./configured-plugin-tool-handle"
import { bindCliSessionHostRuntime } from "./cli-host-runtime"
import {
  registerCliSkillLoadContext,
  releaseCliSkillLoadContext,
  type LoadableSkill,
} from "./skill-load-tool"
import {
  createCliContextAssembler,
  prependTextBlock,
  twinContextBlock,
  type AttachmentSummary,
  type CliContextAssembler,
  type ResolvedCliSessionContext,
} from "./session-context"
import { registerTurnSubagentContext } from "./turn-dispatch"
import { lowestTurnLimit } from "./turn-limit"
import { beforeTurnStops } from "./turn-start"
import { createEnvelopeEmitter } from "./runtime/turn-events"
import {
  clearToolHostStatus,
  publishBuiltinToolHostStatus,
  observeBuiltinToolResult,
  type ToolHostSnapshot,
} from "./tool-host/status"

export class AgentSessionStartupError extends Error {
  readonly code = "plugin_relay_unavailable"
  readonly retryable = true

  constructor(cause: unknown) {
    super("Plugin tool relay failed to start. Retry the turn to reconnect the tool host.", {
      cause,
    })
    this.name = "AgentSessionStartupError"
  }
}

export type { AttachmentSummary }

// Re-exported from `./tool-suppression` so existing
// `import { … } from "./session-runner"` call sites (and tests) stay unchanged.
export { CLI_AUTO_APPROVED_TOOLS, withCliAutoApprovedTools, withCliDisabledMcpTools }

export interface AgentSessionParams {
  config: ResolvedConfig
  sessionId?: string
  /**
   * Session kind forwarded to `toBuildContext`. Defaults to `"direct"`. Set to
   * `"workflow-editor"` (with a `sessionId` shaped `workflow:<id>`) to run the
   * desktop Workflow Copilot agent — `resolveSendOptions` then swaps the prompt
   * + `wf_*` tool whitelist and injects the live editor-store snapshot.
   */
  sessionKind?: import("@cognia/agent-config-types").SessionKind
  home?: string
  /** Lease the sidecar (default: the process's shared one, `acquireCliSidecar`). */
  bootstrap?: (cwd: string, options?: SidecarLeaseOptions) => Promise<CliSidecarLease>
  admitWorkerTool?: NonNullable<SidecarLeaseOptions["workerToolAdmission"]>["admit"]
  resolveOptions?: (ctx: BuildOptionsContext) => Promise<SendOptions>
  /** Definition-owned composition selection, forwarded to the shared resolver. */
  compositionSelection?: AgentCompositionSelectionV1
  /** Definition-owned JSON Schema, lowered onto the native SDK output format. */
  outputSchema?: Record<string, unknown>
  /**
   * The first prompt carries the session's earlier messages itself (a desktop
   * handoff), so the runtime starts empty instead of restoring the transcript.
   */
  historyInPrompt?: boolean
  /**
   * Have the sidecar snapshot each mutating tool call's target files before
   * the call runs (`file_pre_mutation` frames), for a host that rewinds files.
   */
  fileCheckpoints?: boolean
  /** Resolve one CLI-dispatched child with actor-specific transport overrides. */
  resolveSubagentOptions?: (actorRef: string, ctx: BuildOptionsContext) => Promise<SendOptions>
  /** Provide an actor-scoped permission script for one CLI-dispatched child. */
  resolveSubagentGate?: (actorRef: string) => PermissionResponder
  capture?: typeof runAndCaptureAssistantReply
  transcriptFs?: TranscriptFs
  /**
   * Incognito (`cognia-agent chat --no-session`): the conversation leaves
   * nothing on disk. The transcript defaults to an in-memory store (an
   * explicit `transcriptFs` still wins, so the TUI can share its own), and a
   * Claude Agent SDK conversation is kept in the sidecar's memory session
   * store on a private, temporary Claude config home instead of the SDK's
   * session files; closing the session deletes it from that store.
   */
  incognito?: boolean
  /** Delete one in-memory SDK conversation on close. Injected in tests. */
  deleteSdkSession?: (sessionId: string, sendOptions: SdkSessionApiOptions) => Promise<void>
  /** Assemble multimodal content from a typed prompt — encode `@image` refs,
   * inject text/rich-doc content, and resolve `@*.pdf` per the active model.
   * Defaults to {@link buildAttachmentContent}; injected in tests. */
  buildContent?: (
    prompt: string,
    cwd: string
  ) => BuiltAttachmentContent | Promise<BuiltAttachmentContent>
  /** Resolve the MCP servers to expose. Defaults to loading `.mcp.json` from
   * the cwd + home, applying the `/mcp disable` overlay. */
  resolveMcpServers?: () => McpServer[]
  /** Resolve the session-enabled skill ids. Defaults to the `/skill` state file. */
  resolveSkillIds?: () => string[]
  /** Resolve metadata (id/name/description) for the enabled skills, to build the
   * `load_skill` tool's catalog when `skillLoadMode === "name"`. Defaults to a
   * CLI-local Dexie read; injected in tests. Best-effort — a failure yields a
   * generic (still functional) tool. */
  resolveLoadableSkills?: (ids: string[]) => Promise<LoadableSkill[]>
  /** Resolve the per-tool MCP disable overlay (namespaced `mcp__server__tool`
   * names) to union into `disallowedTools`. Defaults to the `mcp-state.json`
   * store; injected in tests. */
  resolveDisabledMcpTools?: () => Set<string>
  /** Open the CLI-local Dexie (installs the `window` + IndexedDB shims that
   * `getDb()` requires) before resolving options. Only invoked when at least
   * one skill is enabled, since that is the lone build-options read the CLI's
   * `toBuildContext` can route through Dexie. Defaults to {@link ensureCliDb};
   * injected in tests. */
  ensureDb?: () => Promise<unknown>
  /** Prompt Center bootstrap; separate from skill DB initialization in tests. */
  primePromptOverrides?: Parameters<typeof createCliContextAssembler>[0]["primePromptOverrides"]
  /** Resolve the user's persisted "Allow always" tool names. Defaults to the
   * `tool-approvals.json` store; injected in tests. */
  resolveApprovedTools?: () => Set<string>
  /** Bootstrap the in-tree plugin runtime (only when `config.pluginTools`).
   * Defaults to {@link ensurePluginRuntime}; injected as a no-op in tests. */
  loadPluginRuntime?: () => Promise<unknown>
  /** Subscribe the `plugin_tool_exec` executor after the sidecar is live (when
   * plugin/web tools are on, or subagents are available so the `dispatch_agent`
   * tool can resolve). Defaults to {@link subscribePluginToolDispatch} with the
   * CLI subagent-aware handle. */
  subscribePluginTools?: () => Promise<UnlistenFn>
  /** Builtin dialog availability. One-shot headless turns disable it; persistent
   * TUI sessions keep their existing dialog consumer. This grants no approval. */
  allowUserInteraction?: boolean
  /** Discover the dispatchable `.cognia/agents/*.md` subagents for this session.
   * Seeds the `dispatch_agent` (Task) tool the model uses to launch a subagent
   * on the non-Anthropic (ai-sdk) channel — that channel has no SDK-native Task
   * tool, so without this the model cannot delegate. Defaults to scanning the
   * cwd + home roots; injected in tests. */
  resolveAgents?: () => Promise<AgentSummary[]>
  /** Resolve the active agent mode (built-in or `.cognia/modes/*.json` custom)
   * for this session. The resolved {@link AgentModeConfig} is threaded into
   * `toBuildContext` so the shared `resolveSendOptions` applies its system-prompt
   * append, tool allow-list, model override, and permission ruleset — exactly as
   * the desktop does. Defaults to resolving `config.agentMode` against the modes
   * discovered under the cwd + home roots; injected in tests. */
  resolveAgentMode?: () => Promise<AgentModeConfig | null>
  /** Send the `claude_set_mode` control message to mutate the LIVE session's
   * permission mode without respawning the sidecar. Resolves the mode the
   * runtime put in force. Defaults to the ipc {@link defaultSetSessionMode};
   * injected in tests. */
  setSessionMode?: (sessionId: string, mode: PermissionModeValue) => Promise<PermissionModeValue>
  /** Close opaque provider memory before rebuilding changed canonical visibility. */
  closeSession?: (sessionId: string) => Promise<void>
  /** Fetch the twin context from the running desktop (only when `config.twin`
   * is enabled). Resolves `null` on any failure — the turn then proceeds
   * without twin grounding. Injected in tests. */
  fetchTwin?: typeof defaultFetchTwinContext
  now?: () => number
  /** Receives the exact execution spec resolved for this live session. */
  onResolvedExecutionSpec?: (
    spec: ResolvedAgentExecutionSpec,
    nativeFileCheckpointing: boolean
  ) => void
  onToolHostStatus?: (snapshot: ToolHostSnapshot) => void
}

/** A model option exposed by the external agent that is currently hosting a session. */
export interface AgentModelOption {
  id: string
  name?: string
}

/** The non-secret identity of the options handed to the sidecar. */
export interface CliRuntimeIdentity {
  engine: string
  engineMode?: string
  model?: string
  provider?: string
  endpoint: string
  workspaceRestricted: boolean
  permissionMode?: string
  effort?: string
}

function endpointIdentity(raw?: string): string {
  if (!raw || raw === "provider-default") return "provider-default"
  try {
    const url = new URL(raw)
    if (url.protocol === "https:" || url.protocol === "http:")
      return url.origin + url.pathname.replace(/\/+$/, "")
  } catch {
    // A malformed URL can itself contain a credential. Never echo it.
  }
  throw new Error("invalid model endpoint")
}

function observeRuntime(options: SendOptions, expectedEndpoint?: string): CliRuntimeIdentity {
  const engine = options.execution?.runtimeAdapter ?? "unknown"
  const baseURL =
    engine === "claude-agent-sdk"
      ? (options.env?.ANTHROPIC_BASE_URL ??
        options.providerCredentials?.baseURL ??
        process.env.ANTHROPIC_BASE_URL)
      : options.providerCredentials?.baseURL
  const endpoint = endpointIdentity(baseURL)
  if (
    expectedEndpoint &&
    (engine === "unknown" || endpoint !== endpointIdentity(expectedEndpoint))
  ) {
    throw new Error("resolved model endpoint does not match --expect-endpoint")
  }
  return {
    engine,
    engineMode: options.engineMode,
    model: options.model,
    provider: options.provider ?? (engine === "claude-agent-sdk" ? "anthropic" : undefined),
    endpoint,
    workspaceRestricted: !options.trustedWorkspaceRoots?.includes(options.cwd ?? ""),
    permissionMode: options.permissionMode,
    effort: options.effort,
  }
}

export interface SendTurnOptions {
  /** Turn limit of THIS turn, on every engine (RPC `maxSteps`). It joins the
   * launch's own limit (`config.maxTurns`); the lowest one holds. */
  maxTurns?: number
  expectedEndpoint?: string
  requireTrustedWorkspace?: boolean
  onRuntime?: (identity: CliRuntimeIdentity) => void
  onPrune?: () => void
  gate: PermissionResponder
  /**
   * The span this turn runs under (the RPC host's `invoke_agent` server span).
   * Stamped onto THIS turn's SendOptions, so the sidecar's spans and an
   * external agent's span join that trace. Absent, the turn carries no trace
   * context at all: the cached SendOptions are reused across turns and must
   * never hand a later turn an earlier one's parent.
   */
  trace?: TraceContext
  /**
   * SDK provenance of THIS turn's message. Set only for text a person typed
   * at this terminal; absent, the turn goes out unattributed. Stamped onto
   * the reused SendOptions per turn, so it never carries into a later,
   * automated turn.
   */
  messageOrigin?: AgentMessageOrigin
  /** Set only by the runtime service after this session received a fence. */
  workerToolAdmission?: boolean
  /**
   * Resolve once no approval is awaiting the user.
   *
   * Held by the tool host before it authorizes anything, so a call that needs
   * no approval does not run while the user is answering a question about a
   * different one. Optional: a caller with no approval UI has no barrier to
   * wait on.
   */
  awaitApprovals?: () => Promise<void>
  /** Preferred canonical stream. When present, the session does not invoke
   * `onEvent`, preventing the same event from being applied twice. */
  onEnvelope?: (envelope: AgentEventEnvelope) => void
  onEvent?: (event: CaptureStreamEvent) => void
  /** Direct reducer actions for sessions whose native event vocabulary is
   * richer than CaptureStreamEvent (external ACP/Codex agents). */
  onAction?: (action: TuiAction) => void
  /** Fired once per session, on the first turn that loads session-enabled
   * skills, with the skill ids that resolved into the prompt. Lets the UI show
   * the user which skills are active. Not fired for plain (skill-less) chat. */
  onActiveSkills?: (skillIds: string[]) => void
  /** Fired once per turn when the prompt referenced one or more `@<path>`
   * attachments, summarising how each was handled. Lets the UI show a notice. */
  onAttachments?: (summary: AttachmentSummary) => void
  /** Fired at most once per session when twin grounding is enabled but the
   * desktop bridge is unreachable — the turn proceeds without twin context. */
  onTwinNotice?: (message: string) => void
  /** Fired once, on the first turn after a resume that left earlier requests
   * out of the model's context (their turn failed before saving a reply). */
  onRestoreNotice?: (message: string) => void
  /** Fired at most once per session when the CLI-local db could not be opened
   * because its snapshot was corrupt or schema-incompatible. The snapshot has
   * been moved aside (see {@link CliDbSnapshotError.preservedPath}) and the turn
   * proceeds without skills. Unlike a transient open failure this MUST reach the
   * user: their sessions/goals/memory are intact on disk, but nothing else says
   * so, and an unannounced empty db reads as silent data loss. */
  onDatabaseError?: (error: CliDbSnapshotError) => void
  /**
   * Original user-submitted text before TUI preprocessing (such as injecting
   * `!command` `<shell_output>` notes for the model). When present, the
   * canonical transcript persists this verbatim while the model still receives
   * `prompt`.
   */
  canonicalPrompt?: string
  signal?: AbortSignal
  timeoutMs?: number
  startedAtEpochMs?: number
  deadlineEpochMs?: number
}

export type AgentSessionUiEvent =
  | Extract<
      import("@cognia/agent-config-types/agent-execution").CanonicalAgentEvent,
      { kind: "extension-ui" }
    >
  | { kind: "input-queue-cleared"; text: string; imagePaths: string[] }

export interface AgentSession {
  /** Host-only control fence; absence cannot authorize replay of opaque memory. */
  assertPersonalControlVisibility?(): Promise<void>
  /** Canonical autonomous turns emitted outside send(), with normal transcript semantics. */
  subscribeEvents?(listener: (event: AgentEventEnvelope) => void): () => void
  cancel?(): Promise<void>
  /** Ephemeral UI requests emitted outside a send turn. */
  subscribeUiEvents?(listener: (event: AgentSessionUiEvent) => void): () => void
  readonly sessionId: string
  send(prompt: string, opts: SendTurnOptions): Promise<RunAndCaptureResult>
  /** Prepare the shared transport for a manual child, without a parent model turn. */
  prepareForSubagent?(): Promise<void>
  /** Check the effective preview tools without starting a model turn or forcing a restart. */
  preparePreviewHost?(signal: AbortSignal): Promise<boolean>
  /** Drop the cached SendOptions so the next `send` re-resolves them — used
   * after `/mcp`, `/skill`, or `/plugin` toggle a server/skill mid-session.
   * Optional so lightweight test doubles need not implement it. */
  invalidateOptions?(patch?: Partial<ResolvedConfig>): void
  /** External runtimes address their own native conversation for compaction. */
  compact?(focus?: string): Promise<void>
  /** Apply the live permission mode in place. Crossing the AI SDK plan
   * boundary rebuilds its tool set from the saved conversation on the next
   * turn. A no-op before the sidecar has spawned — the mode then folds
   * into the first `startSession`. Optional for lightweight test doubles.
   *
   * Resolves the mode in force NOW, which the runtime may have chosen in place
   * of `mode` (Claude Code can answer with a different one). `null` means the
   * running agent could not be switched and its session has to be recreated
   * for the change to be real (an external agent that bakes its policy in at
   * spawn), so the caller can say so instead of showing a mode that is not
   * being enforced. */
  setPermissionMode?(mode: PermissionModeValue): Promise<PermissionModeValue | null>
  /** True once the sidecar has spawned (≥1 `send` happened) — i.e. there is a
   * live session the sidecar knows by `sessionId`, so a manual `/compact` can
   * target it. Optional so lightweight test doubles need not implement it. */
  isLive?(): boolean
  /** Identity stamped on the latest built-in turn sent to this live session. */
  readonly lastTurnId?: string
  /**
   * Apply a `/model` pick to the live session in place, preserving the thread.
   * Resolves `true` when it landed on a live session, `false` when there was
   * nothing live to switch or the agent has no model selection — the caller
   * then relies on the next turn picking the model up from config. Only the
   * external path implements this; the built-in sidecar bakes the model into
   * resolved SendOptions and recreates the session instead.
   */
  setModel?(model: string): Promise<boolean>
  /** Return model options advertised by the live external session. */
  listModels?(): Promise<AgentModelOption[]>
  /**
   * The thinking levels the live session's model actually publishes, projected
   * onto the app's tier vocabulary. `[]` means the surface was read and the
   * model declares no usable depth axis; `null` means the surface could not be
   * read at all (nothing live on a non-ACP preset, or a read failure), where the
   * caller falls back to the full ladder rather than claiming a model has no
   * control it merely hasn't described yet.
   */
  listThinkingLevels?(): Promise<EffortTier[] | null>
  /**
   * Apply a thinking-level pick to the LIVE session now — on Devin the level IS
   * a model variant, so the write lands as a model switch. Resolves the model
   * id the session reports afterwards, or `undefined` for "off" (forward
   * nothing), an agent with no depth axis, or no live session to write.
   */
  setThinkingLevel?(level: ThinkingLevel): Promise<string | undefined>
  /**
   * Deliver user input into the session's IN-FLIGHT turn (Pi `steer`, Codex
   * `turn/steer`). Throws when nothing is executing or the backend cannot
   * steer — the caller then falls back to queue-and-replay. Optional: the
   * built-in sidecar has no live steer channel and does not implement it.
   */
  steer?(text: string): Promise<void>
  close(): Promise<void>
}

/**
 * Create a persistent agent session. Lazy: the sidecar spawns + context
 * resolves on the first `send`. Subsequent sends reuse both.
 *
 * The session's MEANING (prompt, tools, policy, attachments, twin grounding)
 * comes from the shared {@link createCliContextAssembler}; this module owns only
 * the sidecar transport mapping — spawning it, keeping the plugin-tool executor
 * subscribed, and streaming the turn through `runAndCaptureAssistantReply`.
 */
/**
 * What a restore could not bring back, for the notice the next turn shows.
 * `unfinishedTurns` counts requests after the last completed turn: their turn
 * failed before it saved a provider snapshot, so the model never sees them.
 */
export interface RuntimeHistoryRestore {
  unfinishedTurns: number
  /** True when no turn ever completed, so the model starts without history. */
  startsFresh: boolean
}

/** The notice for a restore that left requests out of the model's context. */
export function runtimeHistoryRestoreNotice(restore: RuntimeHistoryRestore): string | undefined {
  const n = restore.unfinishedTurns
  if (n === 0) return undefined
  const requests = n === 1 ? "1 earlier request" : `${n} earlier requests`
  return restore.startsFresh
    ? `Resumed without model history: ${requests} never finished, so the model has not seen ${n === 1 ? "it" : "them"}. Send ${n === 1 ? "it" : "them"} again if you still need the answer.`
    : `Resumed from the last completed turn: ${requests} after it did not finish and ${n === 1 ? "is" : "are"} not in the model's context. Send ${n === 1 ? "it" : "them"} again if you still need the answer.`
}

/**
 * Stamp one turn's trace context onto the session's reused SendOptions, or
 * clear it. The options object outlives the turn, so a context that is not
 * this turn's own must not survive into it (F06).
 */
export function applyTurnTrace(sendOptions: SendOptions, trace: TraceContext | undefined): void {
  if (!trace) {
    delete sendOptions.traceId
    delete sendOptions.spanId
    delete sendOptions.traceparent
    return
  }
  sendOptions.traceId = trace.traceId
  sendOptions.spanId = trace.rootSpanId
  sendOptions.traceparent = toTraceparent(trace)
}

/**
 * Validate a saved provider-conversation snapshot: every message has a known
 * role and content, and every tool call is answered exactly once. Returns the
 * messages to seed, or why the snapshot cannot be replayed faithfully.
 */
function checkConversationSnapshot(
  saved: unknown[]
): NonNullable<SendOptions["initialConversation"]> | string {
  const calls = new Set<string>()
  const messages: NonNullable<SendOptions["initialConversation"]> = []
  for (const raw of saved) {
    if (!raw || typeof raw !== "object") return "a saved message is malformed"
    const message = raw as { role?: string; content?: unknown }
    if (
      typeof message.role !== "string" ||
      !["system", "user", "assistant", "tool"].includes(message.role) ||
      !(typeof message.content === "string" || Array.isArray(message.content))
    )
      return "a saved message has an incompatible format"
    messages.push({ ...message, role: message.role })
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (!part || typeof part !== "object" || typeof part.type !== "string")
        return "a saved message content part is malformed"
      if (part.type === "tool-call") {
        if (typeof part.toolCallId !== "string" || calls.has(part.toolCallId))
          return "a saved tool call has a missing or duplicate id"
        calls.add(part.toolCallId)
      } else if (part?.type === "tool-result") {
        if (!calls.delete(part.toolCallId)) return "a saved tool result has no matching call"
      }
    }
  }
  if (calls.size) return "the saved turn has unresolved tool calls"
  return messages
}

/** The runtime a send's options select. */
function sendRuntime(options: SendOptions): string {
  return (
    options.execution?.runtimeAdapter ??
    (options.provider === "anthropic" ? "claude-agent-sdk" : "ai-sdk")
  )
}

/**
 * Keep a Claude Agent SDK conversation in the sidecar's memory store, scoped
 * to `workspace` for the whole session. Idempotent; re-applied after anything
 * that rebuilds or restores the options, so no send of an incognito session
 * can name a disk-backed store or the SDK's default session files. Other
 * runtimes keep no SDK session.
 */
function keepNativeConversationInMemory(options: SendOptions, workspace: string | null): void {
  if (sendRuntime(options) !== "claude-agent-sdk") return
  options.claudeAgentSdk = sdkOptionsForStorage(
    { backend: "memory", workspace },
    options.claudeAgentSdk
  )
}

/** Continue the native SDK conversation where it stands. */
function continueNativeSession(options: SendOptions, sdkSessionId: string): void {
  options.resumeSessionId = sdkSessionId
  delete options.forkFromSessionId
  if (options.claudeAgentSdk?.resumeSessionAt !== undefined) {
    const sdk = { ...options.claudeAgentSdk }
    delete sdk.resumeSessionAt
    options.claudeAgentSdk = sdk
  }
}

/** Continue a fork of the native SDK conversation that ends at entry `at`. */
function forkNativeSessionAt(options: SendOptions, sdkSessionId: string, at: string): void {
  delete options.resumeSessionId
  options.forkFromSessionId = sdkSessionId
  options.claudeAgentSdk = { ...(options.claudeAgentSdk ?? { version: 1 }), resumeSessionAt: at }
}

/** Reject lossy restoration before dispatching a new provider turn. */
function restoreRuntimeHistory(
  options: SendOptions,
  tail: TranscriptTail,
  history: Awaited<ReturnType<typeof prepareCliPersonalHistory>>,
  appendSystemPrompt: string | undefined,
  incognito = false
): RuntimeHistoryRestore | undefined {
  if (!tail.hasEntries) return undefined
  function fail(reason: string): never {
    throw new Error(
      `Cannot resume this conversation: ${reason}. Start a new session or resume with the original runtime/provider.`
    )
  }
  const latest = tail.latestAssistant
  const saved = latest?.meta?.runtimeHistory as
    | {
        version?: number
        provider?: string
        runtime?: string
        sdkSessionId?: string
        sdkSessionStorage?: EngineSessionStorage
        /** Set by a rewind that cut the transcript right after this reply. */
        resumeAt?: string
        messages?: unknown[]
        personalVisibilityDigest?: string
      }
    | undefined
  const runtime = sendRuntime(options)
  // Only failed requests so far: nothing durable was ever produced, so there is
  // no history to lose by starting the provider conversation empty.
  if (!latest && tail.lastNonSystemRole === "user")
    return { unfinishedTurns: tail.unfinishedUserTurns, startsFresh: true }
  if (saved?.version === 2 && saved.runtime === "ai-sdk")
    fail("the saved provider checkpoint is missing or inconsistent")
  if (!saved || saved.version !== 1)
    fail("the saved transcript has no compatible durable runtime history")
  if (saved.runtime !== runtime || saved.provider !== options.provider)
    fail("the saved runtime/provider differs from this session")
  let checked: ReturnType<typeof checkConversationSnapshot> | undefined
  if (runtime !== "claude-agent-sdk") {
    if (!Array.isArray(saved.messages) || saved.messages.length === 0)
      fail("the provider message snapshot is missing")
    checked = checkConversationSnapshot(saved.messages)
    if (typeof checked === "string") fail(checked)
  }
  if (
    history.withheldMessageIds.length > 0 &&
    saved.personalVisibilityDigest !== history.visibilityDigest
  ) {
    rebuildCliPersonalHistory(options, history.messages, appendSystemPrompt)
    return { unfinishedTurns: 0, startsFresh: false }
  }
  if (runtime === "claude-agent-sdk") {
    if (typeof saved.sdkSessionId !== "string" || !saved.sdkSessionId)
      fail("the native SDK session id is missing")
    if (saved.sdkSessionStorage) {
      if (
        !["filesystem", "host-sqlite", "memory"].includes(saved.sdkSessionStorage.backend) ||
        (saved.sdkSessionStorage.workspace != null &&
          typeof saved.sdkSessionStorage.workspace !== "string")
      )
        fail("the SDK storage binding is invalid")
      // An in-memory conversation exists only in the sidecar of the incognito
      // session that ran it, and an incognito session must not resume (and
      // so append to) a conversation kept on disk.
      if (saved.sdkSessionStorage.backend === "memory" && !incognito)
        fail("the native SDK conversation was kept in memory by an incognito session")
      if (saved.sdkSessionStorage.backend !== "memory" && incognito)
        fail("an incognito session cannot continue a native SDK conversation stored on disk")
      options.claudeAgentSdk = sdkOptionsForStorage(saved.sdkSessionStorage, options.claudeAgentSdk)
    } else if (incognito) {
      fail("an incognito session cannot continue a native SDK conversation stored on disk")
    }
    // A rewind cut the transcript right after this reply: fork the native
    // conversation there, so the turns it dropped are gone from it too. The
    // requests kept after the reply that never finished are not in the fork.
    if (typeof saved.resumeAt === "string" && saved.resumeAt) {
      forkNativeSessionAt(options, saved.sdkSessionId, saved.resumeAt)
      return { unfinishedTurns: tail.unfinishedUserTurns, startsFresh: false }
    }
    continueNativeSession(options, saved.sdkSessionId)
    // The native session keeps its own record of a failed turn, so nothing
    // here can say what it does or does not contain.
    return { unfinishedTurns: 0, startsFresh: false }
  }
  // A turn that failed after the latest snapshot saved nothing durable; the
  // snapshot is still the last complete provider conversation, so resume from
  // it and report the requests it does not contain.
  options.initialConversation = checked as NonNullable<SendOptions["initialConversation"]>
  return { unfinishedTurns: tail.unfinishedUserTurns, startsFresh: false }
}

export function createAgentSession(params: AgentSessionParams): AgentSession {
  const now = params.now ?? Date.now
  const sessionId = params.sessionId ?? mintSessionId(now())
  const home = params.home ?? resolveHome(process.env, os.homedir())
  const incognito = params.incognito === true
  // Incognito never falls back to the transcript file, even when the caller
  // passed no store of its own.
  const transcriptFs =
    params.transcriptFs ?? (incognito ? createTransientTranscriptFs() : undefined)
  const storage = transcriptFs
  const turnHistory = storage
    ? { fs: storage, prepare: () => prepareCliPersonalHistory(home, sessionId, storage) }
    : createTurnHistory(home, sessionId)
  const deleteSdkSession = params.deleteSdkSession ?? defaultDeleteSdkSession
  // The in-memory store's namespace for this session: fixed at the first send
  // so a later cwd change cannot strand the conversation in another scope.
  let memoryWorkspace: string | null | undefined
  const keepInMemory = (options: SendOptions) => {
    if (!incognito) return
    memoryWorkspace ??= options.cwd ?? params.config.cwd ?? null
    keepNativeConversationInMemory(options, memoryWorkspace)
  }
  // Every SDK conversation this session created in the memory store, and the
  // options that address that store, so `close` can delete them.
  const memoryConversations = new Set<string>()
  let memoryStoreTarget: SdkSessionApiOptions | undefined
  const bootstrap = params.bootstrap ?? acquireCliSidecar
  const resolveApprovedTools =
    params.resolveApprovedTools ?? (() => readToolApprovals(home, undefined, params.config.cwd))
  const resolveDisabledMcpTools = params.resolveDisabledMcpTools ?? (() => readDisabledTools(home))
  const resolveMcpServers =
    params.resolveMcpServers ??
    (() => applyDisabled(loadMcpServers([params.config.cwd, home]), readDisabled(home)))
  let activeInvocation: {
    turnId: string
    controller: AbortController
    awaitApprovals?: () => Promise<void>
  } | null = null
  const hostCalls = new Set<Promise<unknown>>()
  const subscribePluginTools =
    params.subscribePluginTools ??
    (() => {
      const execute = makeConfiguredCliPluginToolHandle(
        params.config,
        undefined,
        params.allowUserInteraction !== false
      )
      return subscribePluginToolDispatch({
        sessionId,
        handle: async (request) => {
          const active = activeInvocation
          const rejected = () => ({
            type: "plugin_tool_response" as const,
            sessionId: request.sessionId,
            toolUseId: request.toolUseId,
            error: "Tool invocation cancelled or belongs to an inactive turn",
          })
          if (
            !active ||
            active.controller.signal.aborted ||
            (request.turnId && request.turnId !== active.turnId)
          )
            return rejected()
          let removeAbort = () => {}
          const cancelled = new Promise<void>((resolve) => {
            const onAbort = () => resolve()
            active.controller.signal.addEventListener("abort", onAbort, { once: true })
            removeAbort = () => active.controller.signal.removeEventListener("abort", onAbort)
          })
          try {
            await Promise.race([active.awaitApprovals?.(), cancelled])
          } catch {
            return rejected()
          } finally {
            removeAbort()
          }
          if (activeInvocation !== active || active.controller.signal.aborted) return rejected()
          const pending = execute({
            ...request,
            turnId: active.turnId,
            abortSignal: active.controller.signal,
          })
          hostCalls.add(pending)
          try {
            return await pending
          } finally {
            hostCalls.delete(pending)
          }
        },
      })
    })
  const setSessionMode = params.setSessionMode ?? defaultSetSessionMode

  // Ends when the session closes, so a start still in progress stops with it.
  const lifetime = new AbortController()

  // Storage restored from the CLI transcript can turn off native checkpoints.
  // Publish the resolved spec with the effective setting after that step.
  let pendingSpec: ResolvedAgentExecutionSpec | undefined
  const assembler: CliContextAssembler = createCliContextAssembler({
    config: params.config,
    allowUserInteraction: params.allowUserInteraction,
    sessionId,
    home,
    now,
    ...(params.sessionKind ? { sessionKind: params.sessionKind } : {}),
    ...(params.resolveOptions ? { resolveOptions: params.resolveOptions } : {}),
    ...(params.buildContent ? { buildContent: params.buildContent } : {}),
    resolveMcpServers,
    ...(params.resolveSkillIds ? { resolveSkillIds: params.resolveSkillIds } : {}),
    ...(params.resolveLoadableSkills
      ? { resolveLoadableSkills: params.resolveLoadableSkills }
      : {}),
    resolveDisabledMcpTools,
    ...(params.ensureDb ? { ensureDb: params.ensureDb } : {}),
    ...(params.primePromptOverrides ? { primePromptOverrides: params.primePromptOverrides } : {}),
    resolveApprovedTools,
    ...(params.loadPluginRuntime ? { loadPluginRuntime: params.loadPluginRuntime } : {}),
    ...(params.resolveAgents ? { resolveAgents: params.resolveAgents } : {}),
    ...(params.resolveAgentMode ? { resolveAgentMode: params.resolveAgentMode } : {}),
    ...(params.fetchTwin ? { fetchTwin: params.fetchTwin } : {}),
    ...(params.onResolvedExecutionSpec
      ? {
          onResolvedExecutionSpec: (spec) => {
            pendingSpec = spec
          },
        }
      : {}),
    ...(params.compositionSelection ? { compositionSelection: params.compositionSelection } : {}),
    signal: lifetime.signal,
  })

  let boot: CliSidecarLease | null = null
  let readyPromise: Promise<ResolvedCliSessionContext> | null = null
  /** Set by the first restore; shown once, on the turn that follows it. */
  let pendingRestoreNotice: string | undefined
  let pluginUnsub: UnlistenFn | null = null
  // Bind this session's provider/search config so `ctx.ai.*` and
  // `ctx.agent.invokeTool` resolve to THIS session's credentials. Bound at
  // construction rather than on first use: a plugin activating during
  // bootstrap can already reach the model, and two concurrent sessions must
  // never share one binding.
  const releaseHostRuntime = bindCliSessionHostRuntime(params.config, sessionId)
  let closed = false
  let skillsAnnounced = false
  let databaseErrorShown = false
  // Twin persona: the assembler emits it once per resolved context; the sidecar
  // path folds it into the cached system prompt (the interactive channel caches
  // its SendOptions and cannot re-resolve the prompt per turn).
  let sendOptionsOverrideMode: PermissionModeValue | null = null
  let turnSequence = 0
  let lastTurnId: string | undefined
  // A completed Claude query retires. Its transport and native transcript
  // still exist, but live controls are only accepted during an invocation.
  const idleClaude = () =>
    activeInvocation === null &&
    assembler.peek()?.sendOptions.execution?.runtimeAdapter === "claude-agent-sdk"
  let workerToolAdmissionEnabled = false
  let personalVisibilityDigest: string | undefined
  let lastSdkSessionId: string | undefined
  // Until a turn of this session saves its own runtime history, each options
  // object it sends with needs what the restore set: where the native
  // conversation continues or forks, or the snapshot it resumes from.
  let restoredHistoryConsumed = false
  const restoredOptions = new WeakSet<SendOptions>()
  let lastSurfaceDigest: string | undefined
  // The live gate can change modes mid-turn. Tool registration and MCP
  // connections still reflect the mode the AI SDK executor started with.
  let liveAiSdkPlan: boolean | undefined
  let optionsInvalidated = false
  const baseAppendPrompts = new WeakMap<SendOptions, string | undefined>()
  // What the agent mode or a grant resolved, before a turn's own limit.
  const baseMaxTurns = new WeakMap<SendOptions, number | undefined>()

  function recordPersonalVisibility(
    options: SendOptions,
    history: Awaited<ReturnType<typeof prepareCliPersonalHistory>>
  ): void {
    personalVisibilityDigest = history.visibilityDigest
    options.personalVisibilityDigest = history.visibilityDigest
    options.personalVisibilityHasWithheld = history.withheldMessageIds.length > 0
    // No old engine memory is hidden from these readers. Upgrade the retained
    // resume identity without discarding it, including control-only turns.
    if (history.withheldMessageIds.length > 0) return
    const latest = history.entries.findLastIndex((entry) => entry.role === "assistant")
    const saved = history.entries[latest]?.meta?.runtimeHistory
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return
    const runtimeHistory = saved as Record<string, unknown>
    if (runtimeHistory.personalVisibilityDigest === history.visibilityDigest) return
    writeTranscript(
      home,
      sessionId,
      // A digest upgrade rewrites the file. Use the lossless rows, including
      // all provider checkpoints that the turn projection deliberately omits.
      readTranscript(home, sessionId, transcriptFs, "stored").map((entry, index) =>
        index === latest
          ? {
              ...entry,
              meta: {
                ...entry.meta,
                runtimeHistory: {
                  ...(entry.meta?.runtimeHistory as Record<string, unknown>),
                  personalVisibilityDigest: history.visibilityDigest,
                },
              },
            }
          : entry
      ),
      transcriptFs
    )
  }

  function publishStatus(
    session: ResolvedCliSessionContext,
    phase: "initializing" | "ready" | "failed",
    reason?: string
  ) {
    const snapshot = publishBuiltinToolHostStatus(session, phase, reason)
    params.onToolHostStatus?.(snapshot)
  }

  function invalidateOptions(patch?: Partial<ResolvedConfig>) {
    assembler.invalidate(patch)
    if (patch) params = { ...params, config: assembler.config }
    // Re-resolve skills next turn and re-announce them (the user may have just
    // toggled a skill via `/skill`). The rebuilt options also lose the appended
    // twin persona, which the assembler re-emits on the next grounded turn.
    skillsAnnounced = false
    optionsInvalidated = true
  }

  function ensureReady() {
    if (!readyPromise) {
      readyPromise = initializeReady().finally(() => {
        readyPromise = null
      })
    }
    return readyPromise
  }

  async function initializeReady() {
    if (closed) throw new Error("agent session is closed")
    // Wait for the next turn so an approval never tears down the invocation
    // that requested it. Resolve the acknowledged choice through policy, even
    // when another control already invalidated the cached options.
    if (
      sendOptionsOverrideMode &&
      liveAiSdkPlan !== undefined &&
      (optionsInvalidated || liveAiSdkPlan !== (sendOptionsOverrideMode === "plan"))
    ) {
      invalidateOptions({ permissionMode: sendOptionsOverrideMode, permissionModeExplicit: true })
      sendOptionsOverrideMode = null
    }
    // The plugin runtime behind this belongs to the process and may go on after
    // the session closes, so closing does not wait for it.
    const session = await unlessAborted(assembler.resolveSession(), lifetime.signal)
    if (!baseAppendPrompts.has(session.sendOptions))
      baseAppendPrompts.set(session.sendOptions, session.sendOptions.appendSystemPrompt)
    // Before the spec is published below: the memory store rules out native
    // file checkpointing, and the published setting must say so.
    keepInMemory(session.sendOptions)
    if (boot?.isCurrent?.() === false) {
      // The proxy may already target another session's replacement process.
      // Retire only our dead lease, then seed a new one from durable history.
      const expired = boot
      boot = null
      restoredHistoryConsumed = false
      lastSurfaceDigest = undefined
      liveAiSdkPlan = undefined
      await expired.shutdown()
      if (closed) throw new Error("agent session is closed")
    }
    if (!boot) {
      // Read canonical history before touching opaque runtime restore state.
      const history = await turnHistory.prepare()
      const carried = params.historyInPrompt === true && turnSequence === 0
      const restored = carried
        ? undefined
        : restoreRuntimeHistory(
            session.sendOptions,
            readTranscriptTail(home, sessionId, transcriptFs),
            history,
            baseAppendPrompts.get(session.sendOptions),
            incognito
          )
      restoredOptions.add(session.sendOptions)
      recordPersonalVisibility(session.sendOptions, history)
      pendingRestoreNotice = restored ? runtimeHistoryRestoreNotice(restored) : undefined
      publishStatus(session, "initializing")
      try {
        boot = await bootstrap(params.config.cwd, {
          signal: lifetime.signal,
          ...(params.admitWorkerTool
            ? { workerToolAdmission: { sessionId, admit: params.admitWorkerTool } }
            : {}),
        })
      } catch (error) {
        publishStatus(session, "failed", error instanceof Error ? error.message : String(error))
        throw error
      }
      if (closed) throw new Error("agent session is closed")
      // The transport is now live — subscribe the plugin-tool executor so the
      // model's plugin tool calls round-trip back here for execution. This MUST
      // be unconditional: `resolveSendOptions` always appends the `ask_user`
      // elicitation tool to `options.pluginTools` AND its manifest disables the
      // 120s relay timeout, so an unsubscribed `ask_user` call hangs the turn
      // forever. Web tools, plugin tools, and `dispatch_agent` ride the same
      // wire, so a single subscription serves them too.
      if (!pluginUnsub) {
        try {
          pluginUnsub = await subscribePluginTools()
        } catch (cause) {
          const failedBoot = boot
          boot = null
          try {
            await failedBoot.shutdown()
          } catch {
            /* preserve the startup failure */
          }
          const error = new AgentSessionStartupError(cause)
          publishStatus(session, "failed", error.message)
          throw error
        }
      }
    }
    // A `/mode` switch applied to the LIVE sidecar session must survive a later
    // local read of the cached options.
    if (sendOptionsOverrideMode) session.sendOptions.permissionMode = sendOptionsOverrideMode
    if (params.fileCheckpoints) session.sendOptions.fileCheckpointFrames = true
    if (pendingSpec) {
      params.onResolvedExecutionSpec?.(
        pendingSpec,
        session.sendOptions.claudeAgentSdk?.enableFileCheckpointing === true
      )
      pendingSpec = undefined
    }
    publishStatus(session, "ready")
    if (params.outputSchema) {
      session.sendOptions.claudeAgentSdk = {
        ...session.sendOptions.claudeAgentSdk,
        version: session.sendOptions.claudeAgentSdk?.version ?? 1,
        outputFormat: { type: "json_schema", schema: params.outputSchema },
      }
    }
    return session
  }

  return {
    sessionId,
    async prepareForSubagent() {
      await ensureReady()
    },
    async send(prompt, opts) {
      const session = await beforeTurnStops(opts.signal, ensureReady)
      if (pendingRestoreNotice) {
        opts.onRestoreNotice?.(pendingRestoreNotice)
        pendingRestoreNotice = undefined
      }
      const sendOptions = session.sendOptions
      if (opts.onRuntime || opts.expectedEndpoint || opts.requireTrustedWorkspace) {
        const runtime = observeRuntime(sendOptions, opts.expectedEndpoint)
        const { engine, engineMode } = params.config
        if (opts.expectedEndpoint && engine && engine !== runtime.engine)
          throw new Error("resolved engine does not match --engine")
        if (opts.expectedEndpoint && engineMode && engineMode !== runtime.engineMode)
          throw new Error("resolved engine mode does not match --engine-mode")
        if (
          opts.requireTrustedWorkspace &&
          (runtime.workspaceRestricted || !sendOptions.cwd || !isTrusted(home, sendOptions.cwd))
        )
          throw new Error("--require-trusted-workspace requires a trusted workspace")
        opts.onRuntime?.(runtime)
      }
      // F11: Preserve Anthropic resumeSessionId across `invalidateOptions()`
      // rebuilds so toggling `/skill` or `/mcp` mid-session never wipes
      // conversation history.
      if (!sendOptions.resumeSessionId && lastSdkSessionId) {
        sendOptions.resumeSessionId = lastSdkSessionId
      }
      const personalHistory = await beforeTurnStops(opts.signal, () => turnHistory.prepare())
      const admissionEnabled = opts.workerToolAdmission === true
      const runtimeName =
        sendOptions.execution?.runtimeAdapter ??
        (sendOptions.provider === "anthropic" ? "claude-agent-sdk" : "ai-sdk")
      const aiSdkPlan = runtimeName === "ai-sdk" ? sendOptions.permissionMode === "plan" : undefined
      const nextSurfaceDigest = JSON.stringify([
        runtimeSurfaceDigest(sendOptions),
        session.additionalDirectories,
      ])
      const surfaceChanged =
        optionsInvalidated &&
        turnSequence > 0 &&
        lastSurfaceDigest !== undefined &&
        (aiSdkPlan !== liveAiSdkPlan || nextSurfaceDigest !== lastSurfaceDigest)
      const rebuild =
        (turnSequence > 0 && admissionEnabled !== workerToolAdmissionEnabled) || surfaceChanged
      if (rebuild) {
        // Retained sidecars keep their initial tool/skill/MCP surface: close
        // and rehydrate via transcript/resumeSessionId so the updated surface
        // takes effect immediately on both Anthropic and AI SDK without losing
        // conversation history.
        await (params.closeSession ?? defaultCloseSession)(sessionId)
        restoreRuntimeHistory(
          sendOptions,
          readTranscriptTail(home, sessionId, transcriptFs),
          personalHistory,
          baseAppendPrompts.get(sendOptions),
          incognito
        )
        restoredOptions.add(sendOptions)
        if (!sendOptions.resumeSessionId && lastSdkSessionId) {
          sendOptions.resumeSessionId = lastSdkSessionId
        }
      } else if (!restoredHistoryConsumed && !restoredOptions.has(sendOptions)) {
        // Options rebuilt (`/mcp`, `/skill`) before a turn saved its own
        // history have lost what the restore set on the first ones.
        restoreRuntimeHistory(
          sendOptions,
          readTranscriptTail(home, sessionId, transcriptFs),
          personalHistory,
          baseAppendPrompts.get(sendOptions),
          incognito
        )
        restoredOptions.add(sendOptions)
      }
      // A failed close or restore must retry before another turn can use the
      // old tool set. Keep any newer invalidation received while awaiting close.
      if (assembler.peek() === session) optionsInvalidated = false
      lastSurfaceDigest = nextSurfaceDigest
      // An acknowledgment racing a send changes the gate, not the executor
      // already running. Only a fresh registration can change this value.
      if (liveAiSdkPlan === undefined || rebuild) liveAiSdkPlan = aiSdkPlan
      workerToolAdmissionEnabled = admissionEnabled
      if (admissionEnabled) sendOptions.workerToolAdmission = true
      else delete sendOptions.workerToolAdmission
      if (
        personalHistory.withheldMessageIds.length > 0 &&
        personalVisibilityDigest !== personalHistory.visibilityDigest
      ) {
        rebuildCliPersonalHistory(
          sendOptions,
          personalHistory.messages,
          baseAppendPrompts.get(sendOptions)
        )
      }
      recordPersonalVisibility(sendOptions, personalHistory)
      const turnNumber = turnSequence++
      const turnIdentity = {
        runId: `${sessionId}:r${turnNumber}`,
        turnId: `${sessionId}:t${turnNumber}`,
        attemptId: `${sessionId}:t${turnNumber}:a0`,
      }
      sendOptions.turnId = turnIdentity.turnId
      lastTurnId = turnIdentity.turnId
      applyTurnTrace(sendOptions, opts.trace)
      applyMessageOrigin(sendOptions, opts.messageOrigin)
      if (sendOptions.execution) {
        sendOptions.execution = {
          ...sendOptions.execution,
          identity: {
            ...sendOptions.execution.identity,
            runId: turnIdentity.runId,
            attemptId: turnIdentity.attemptId,
          },
        }
      }
      // The one limit both engines read (`maxTurns` is the Claude Agent SDK's
      // own option, and the ai-sdk loop takes it before `aiSdkMaxSteps`). The
      // options are reused, so each turn starts from what was resolved.
      if (!baseMaxTurns.has(sendOptions)) baseMaxTurns.set(sendOptions, sendOptions.maxTurns)
      const turnLimit = lowestTurnLimit(
        baseMaxTurns.get(sendOptions),
        params.config.maxTurns,
        opts.maxTurns
      )
      if (turnLimit === undefined) delete sendOptions.maxTurns
      else sendOptions.maxTurns = turnLimit
      // Non-Anthropic (ai-sdk) channel agentic step budget. The sidecar's
      // `dispatchAiSdk` runs a manual agent loop and continues across tool-call
      // legs up to this many steps; without it the channel silently stopped after
      // a single 16-step leg.
      if (sendOptions.aiSdkMaxSteps === undefined && params.config.aiSdkMaxSteps !== undefined) {
        sendOptions.aiSdkMaxSteps = params.config.aiSdkMaxSteps
      }
      const verification = params.config.verificationRuntime
      const budgetStart = opts.startedAtEpochMs ?? now()
      const budgetDeadline =
        opts.deadlineEpochMs ?? (opts.timeoutMs ? budgetStart + opts.timeoutMs : undefined)
      if (verification?.enabled === true && budgetDeadline !== undefined) {
        sendOptions.verificationBudget = {
          startedAtEpochMs: budgetStart,
          deadlineEpochMs: budgetDeadline,
          ...(verification.maxBatchMs !== undefined ? { maxBatchMs: verification.maxBatchMs } : {}),
          ...(verification.verificationFraction !== undefined
            ? { verificationFraction: verification.verificationFraction }
            : {}),
          ...(verification.completionReserveMs !== undefined
            ? { completionReserveMs: verification.completionReserveMs }
            : {}),
        }
      } else {
        delete sendOptions.verificationBudget
      }
      // Per-tool execution deadline for read-only built-ins on the ai-sdk
      // channel. Without it a file-walk tool that hangs on a huge tree keeps the
      // stream-idle watchdog paused, so the turn only dies at the wall clock.
      if (
        sendOptions.toolExecutionTimeoutMs === undefined &&
        params.config.toolExecutionTimeoutMs !== undefined
      ) {
        sendOptions.toolExecutionTimeoutMs = params.config.toolExecutionTimeoutMs
      }
      // Announce the active skills exactly once per session. After
      // `invalidateOptions` the set re-resolves and re-announces.
      if (!skillsAnnounced && session.activeSkillIds.length > 0) {
        skillsAnnounced = true
        opts.onActiveSkills?.(session.activeSkillIds)
      }
      // Report an unsafe snapshot exactly once per session: the turn succeeds,
      // but the user must hear that their data was moved aside.
      if (session.databaseError && !databaseErrorShown) {
        databaseErrorShown = true
        opts.onDatabaseError?.(session.databaseError)
      }
      const turn = await beforeTurnStops(opts.signal, () =>
        assembler.resolveTurn(prompt, session, opts.signal)
      )
      const scopedSkillIds = [
        ...(session.skillLoadScope?.allowedSkillIds ?? session.activeSkillIds),
        ...(turn.contextualSkillIds ?? []),
      ]
      if (scopedSkillIds.length > 0) {
        registerCliSkillLoadContext(sessionId, {
          allowedSkillIds: scopedSkillIds,
          deliveredSkillIds: session.skillLoadScope?.deliveredSkillIds,
          allowDisabledSkillIds: session.skillLoadScope?.allowDisabledSkillIds,
          turnId: turnIdentity.turnId,
          attemptId: turnIdentity.attemptId,
        })
      } else {
        releaseCliSkillLoadContext(sessionId)
      }
      if (turn.twinNotice) opts.onTwinNotice?.(turn.twinNotice)
      // The twin persona is session-stable, so it appends to the cached system
      // prompt rather than riding every message.
      if (turn.stableTwinContext) {
        sendOptions.systemPrompt = sendOptions.systemPrompt
          ? `${sendOptions.systemPrompt}\n\n${turn.stableTwinContext}`
          : turn.stableTwinContext
      }
      if (turn.attachments) opts.onAttachments?.(turn.attachments)
      const persistedPrompt = opts.canonicalPrompt ?? prompt
      appendTranscript(
        home,
        sessionId,
        {
          role: "user",
          content: persistedPrompt,
          ...(turn.attachmentParts?.length
            ? {
                schemaVersion: 1 as const,
                parts: [{ type: "text" as const, text: persistedPrompt }, ...turn.attachmentParts],
              }
            : {}),
        },
        turnHistory.fs,
        now()
      )
      // Publish this turn's dispatch context so a model-driven `dispatch_agent`
      // call can launch a subagent over the live sidecar with THIS turn's gate,
      // signal, and resolved provider/MCP context.
      const clearDispatch = registerTurnSubagentContext({
        session,
        config: params.config,
        home,
        gate: opts.gate,
        allowUserInteraction: params.allowUserInteraction,
        ...(opts.awaitApprovals ? { awaitApprovals: opts.awaitApprovals } : {}),
        ...(params.resolveSubagentOptions
          ? { resolveSubagentOptions: params.resolveSubagentOptions }
          : {}),
        ...(params.resolveSubagentGate ? { resolveSubagentGate: params.resolveSubagentGate } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        approvedTools: resolveApprovedTools(),
        disabledMcpTools: resolveDisabledMcpTools(),
        ...(admissionEnabled ? { workerToolAdmissionSessionId: sessionId } : {}),
      })
      // Per-turn twin RAG rides the user content as a <twin-context> block —
      // the cached SendOptions can't carry a fresh system prompt each turn.
      const turnContent = turn.dynamicTwinContext
        ? prependTextBlock(turn.content, twinContextBlock(turn.dynamicTwinContext))
        : turn.content
      let result: RunAndCaptureResult
      const envelopeEmitter = opts.onEnvelope
        ? createEnvelopeEmitter({
            identity: {
              sessionId,
              ...turnIdentity,
              hostRef: "desktop-sidecar",
              runtime: sendOptions.execution?.runtimeAdapter ?? "builtin",
            },
            onEnvelope: (envelope) => {
              const status = observeBuiltinToolResult(sessionId, envelope.event)
              if (status) params.onToolHostStatus?.(status)
              opts.onEnvelope?.(envelope)
            },
            now: () => new Date(now()),
          })
        : undefined
      const controller = new AbortController()
      const onAbort = () => controller.abort()
      if (opts.signal?.aborted) controller.abort()
      else opts.signal?.addEventListener("abort", onAbort, { once: true })
      const invocation = {
        turnId: turnIdentity.turnId,
        controller,
        awaitApprovals: opts.awaitApprovals,
      }
      activeInvocation = invocation
      const runtimeHistoryFor = (
        run: { sdkSessionId?: string; sdkEntryId?: string },
        snapshot?: unknown[]
      ) => ({
        version: 1,
        runtime: runtimeName,
        provider: sendOptions.provider,
        personalVisibilityDigest,
        ...(run.sdkSessionId || sendOptions.resumeSessionId
          ? {
              sdkSessionId: run.sdkSessionId ?? sendOptions.resumeSessionId,
              sdkSessionStorage: sdkSessionStorageFromOptions(sendOptions),
            }
          : {}),
        // Where this reply ends in that conversation, for a rewind to fork at.
        ...(run.sdkSessionId && run.sdkEntryId ? { sdkEntryId: run.sdkEntryId } : {}),
        ...(snapshot ? { messages: snapshot } : {}),
      })
      const saveInterruptedTurn = (partial: RunAndCapturePartial): void => {
        noteConversation(partial.sdkSessionId)
        if (partial.sdkSessionId) {
          lastSdkSessionId = partial.sdkSessionId
          continueNativeSession(sendOptions, partial.sdkSessionId)
        }
        // Only a history a later restore accepts is worth recording: an entry
        // it would reject would turn a resumable session into a refused one.
        // The native SDK keeps its own record and needs only the session id.
        let snapshot: unknown[] | undefined
        if (runtimeName === "claude-agent-sdk") {
          if (!(partial.sdkSessionId || sendOptions.resumeSessionId)) return
        } else {
          if (!partial.conversationSnapshot?.length) return
          if (typeof checkConversationSnapshot(partial.conversationSnapshot) === "string") return
          snapshot = partial.conversationSnapshot
        }
        // Same rule as a completed turn: the restored seed is now consumed.
        delete sendOptions.initialConversation
        restoredHistoryConsumed = true
        appendTranscript(
          home,
          sessionId,
          {
            role: "assistant",
            content: partial.text,
            meta: {
              model: sendOptions.model,
              provider: sendOptions.provider,
              interrupted: true,
              runtimeHistory: runtimeHistoryFor(partial, snapshot),
            },
          },
          turnHistory.fs,
          now()
        )
      }
      // The restore and rebuild paths above can rewrite the store; nothing an
      // incognito session dispatches may name anything but memory.
      keepInMemory(sendOptions)
      const inMemory = sendOptions.claudeAgentSdk?.sessionStore?.backend === "memory"
      if (inMemory)
        memoryStoreTarget = {
          ...(sendOptions.cwd ? { cwd: sendOptions.cwd } : {}),
          ...(sendOptions.execution ? { execution: sendOptions.execution } : {}),
          claudeAgentSdk: sendOptions.claudeAgentSdk,
        }
      const noteConversation = (sdkSessionId: string | undefined) => {
        if (inMemory && sdkSessionId) memoryConversations.add(sdkSessionId)
      }
      try {
        const capture = params.capture ?? captureCliReply.bind(null, home, personalHistory.entries)
        result = await capture(sessionId, turnContent, sendOptions, {
          // This session's history is the JSONL transcript plus the restored
          // provider snapshot above, not an app Dexie row.
          transcriptRuntime: "host-owned",
          // Known as soon as the stream names it, so a turn that fails later
          // still has its in-memory conversation deleted on close.
          ...(inMemory ? { onSdkSessionId: noteConversation } : {}),
          signal: opts.signal,
          timeoutMs: opts.timeoutMs,
          // Idle (read) watchdog: interrupt a turn whose provider stream stalls
          // mid-flight.
          idleTimeoutMs: params.config.streamIdleTimeoutMs,
          // A person at the terminal answers asks (ADR-0239: an outbound
          // call to anyone but its origin thread waits for them).
          outboundPolicy: { unattended: false },
          onPermissionRequest: async (request) => {
            const approved = resolveApprovedTools()
            // A per-call ask (ADR-0201, an outbound recipient) is never
            // answered from a remembered approval.
            if (
              !request.requiresPerCallApproval &&
              !request.requiresHumanApproval &&
              (approved.has(request.toolName) ||
                approved.has(approvalKey(request.toolName, request.input)))
            ) {
              return { decision: "allow" }
            }
            return opts.gate(request)
          },
          ...(envelopeEmitter
            ? {
                onCanonicalEvent: (
                  event: import("@cognia/agent-config-types/agent-execution").CanonicalAgentEvent
                ) => {
                  if (event.kind !== "diagnostic") envelopeEmitter.emit(event)
                  else if (
                    event.runtime === "ai-sdk" &&
                    event.payload &&
                    typeof event.payload === "object" &&
                    "subtype" in event.payload &&
                    event.payload.subtype === "context_pruned"
                  ) {
                    opts.onPrune?.()
                  }
                },
              }
            : {}),
          onEvent: envelopeEmitter
            ? (event) => {
                envelopeEmitter.fromCapture(event)
              }
            : opts.onEvent,
        })
      } catch (error) {
        // An interrupted turn still did work: the steps that completed are in
        // the sidecar's snapshot. Save them as this turn's durable history so
        // `--continue` resumes from the interrupted work rather than refusing,
        // or silently dropping everything the turn did.
        if (error instanceof RunAndCaptureError && error.code === "aborted" && error.partial) {
          saveInterruptedTurn(error.partial)
        }
        throw error
      } finally {
        controller.abort()
        opts.signal?.removeEventListener("abort", onAbort)
        if (activeInvocation === invocation) activeInvocation = null
        releaseCliSkillLoadContext(sessionId)
        clearDispatch()
        // Defensive: `registerTurnSubagentContext` is a no-op when the tool was
        // never surfaced, so clear unconditionally in case a nested run left an
        // entry behind.
        clearCliSubagentContext(sessionId)
      }
      if (envelopeEmitter) {
        for (const surfaceId of result.a2uiSurfaceOrder) {
          const surface = result.a2uiSurfaces[surfaceId]
          if (!surface) continue
          envelopeEmitter.emit({
            kind: "content-part",
            partId: `a2ui:${surfaceId}`,
            operation: "upsert",
            part: {
              type: "a2ui",
              surfaceId,
              source: "mcp-bridge",
              payload: { ...surface },
            },
          })
        }
      }
      noteConversation(result.sdkSessionId)
      if (result.sdkSessionId) {
        lastSdkSessionId = result.sdkSessionId
        continueNativeSession(sendOptions, result.sdkSessionId)
      }
      // A restored provider snapshot seeds the first completed turn only. The
      // sidecar restarts any session whose send carries one (`restartReason`),
      // so leaving it set replayed the saved history on every later turn and
      // dropped each live turn after a `--continue`. A failed turn keeps it,
      // because the durable history still ends where the snapshot does.
      delete sendOptions.initialConversation
      restoredHistoryConsumed = true
      appendTranscript(
        home,
        sessionId,
        {
          role: "assistant",
          content: result.text,
          meta: {
            model: sendOptions.model,
            provider: sendOptions.provider,
            ...(result.usage ? { usage: result.usage } : {}),
            runtimeHistory: runtimeHistoryFor(result, result.conversationSnapshot),
          },
        },
        turnHistory.fs,
        now()
      )
      return result
    },
    invalidateOptions,
    async setPermissionMode(mode) {
      // Before the sidecar has spawned there is no live session to mutate — the
      // mode is already in `params.config` and folds into the first
      // `startSession` via the resolver. Do nothing (and never respawn).
      if (closed || boot === null || boot.isCurrent?.() === false || turnSequence === 0) return mode
      const inForce = idleClaude() ? mode : await setSessionMode(sessionId, mode)
      // Keep the cached options coherent so a later local read reflects the
      // live mode.
      sendOptionsOverrideMode = inForce
      const cached = assembler.peek()
      if (cached) {
        cached.sendOptions.permissionMode = inForce
        params.onToolHostStatus?.(publishBuiltinToolHostStatus(cached, "ready"))
      }
      return inForce
    },
    get lastTurnId() {
      return lastTurnId
    },
    isLive() {
      return (
        boot !== null &&
        boot.isCurrent?.() !== false &&
        turnSequence > 0 &&
        !closed &&
        !idleClaude()
      )
    },
    async assertPersonalControlVisibility() {
      if (closed || !personalVisibilityDigest) throw new Error("personal_visibility_changed")
      const history = await turnHistory.prepare()
      const cached = assembler.peek()
      if (
        history.withheldMessageIds.length === 0 ||
        history.visibilityDigest === personalVisibilityDigest
      ) {
        if (cached) recordPersonalVisibility(cached.sendOptions, history)
        return
      }
      await (params.closeSession ?? defaultCloseSession)(sessionId)
      if (cached) {
        rebuildCliPersonalHistory(
          cached.sendOptions,
          history.messages,
          baseAppendPrompts.get(cached.sendOptions)
        )
      }
      // Keep the old identity until send() dispatches the rebuilt history. A
      // cancelled in-flight turn must not persist its old snapshot as new.
      throw new Error("personal_visibility_changed")
    },
    async close() {
      if (closed) return
      closed = true
      lifetime.abort(new Error("agent session is closed"))
      // A cold manual dispatch may still be starting the owned transport.
      // Wait for it before detaching subscribers and shutting that transport down.
      await readyPromise?.catch(() => undefined)
      activeInvocation?.controller.abort()
      activeInvocation = null
      // Bridge unsubscribe only removes the owner; accepted child calls must
      // finish interruption and journal writes before transport/storage retire.
      await Promise.allSettled([...hostCalls])
      // Cancel background subagents owned by this session on teardown (P71).
      cancelSessionCliBackgroundRuns(sessionId)
      clearToolHostStatus(sessionId)
      // Drop any lingering dispatch context (defensive — `send` clears it per
      // turn, but a close mid-turn must not leave a stale entry behind).
      clearCliSubagentContext(sessionId)
      releaseHostRuntime()
      if (pluginUnsub) {
        try {
          await pluginUnsub()
        } catch {
          // best-effort detach
        }
        pluginUnsub = null
      }
      if (boot) {
        const lease = boot
        try {
          try {
            // A shared process can outlive this session. Close its retained
            // conversation before the TUI can rewind and reuse the same id.
            if (lease.isCurrent?.()) await (params.closeSession ?? defaultCloseSession)(sessionId)
          } finally {
            // An incognito conversation lives only in that process's memory
            // store: delete it now rather than whenever the shared process
            // exits. A process that is gone took it along.
            const target = memoryStoreTarget
            if (lease.isCurrent?.() && target)
              await Promise.allSettled(
                [...memoryConversations].map((id) => deleteSdkSession(id, target))
              )
            memoryConversations.clear()
          }
        } finally {
          await lease.shutdown()
        }
      }
    },
  }
}
