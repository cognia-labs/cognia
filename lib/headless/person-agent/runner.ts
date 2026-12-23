/**
 * One sandboxed agent process per member conversation.
 *
 * A turn in a member's agent conversation runs here, in their person brain:
 *
 * 1. **Lease.** `person_agent_lease_prepare` mints a task lease against the
 *    org's credential for the agent's model family. The member never sees the
 *    key; the agent gets only the lease token and the task envelope. The Host
 *    keeps the lease alive for exactly as long as the process lives.
 * 2. **Spawn.** The shared ExternalAgentManager connects the catalog runtime
 *    through the person plane (`./process-plane.ts`), which rewrites the spawn
 *    to the person contract. The Host places it in gVisor, mounts only the
 *    member's personal workspace at `/workspace`, and writes the broker config.
 * 3. **Stream.** Events become the assistant message's parts with the same
 *    projector the desktop uses, persisted at most once a second and once more
 *    when the turn settles. The same parts reach the member's devices live as
 *    `transcript://live` frames, at most every 100 ms
 *    (`lib/chat/transcript/live-frames.ts`).
 * 4. **Decide.** Tool permissions are granted: the sandbox is the boundary
 *    (no egress, only the personal workspace, only the gateway reachable).
 *    Elicitations and interactive questions are declined; a member device
 *    cannot answer them in a partition.
 *
 * Every turn holds an execution-broker lease from admission until it settles,
 * as every other agent run in a brain does. That is how the brain's `ai-turn`
 * ceiling bounds member turns, and how the run count the brain reports to the
 * Host sees one running: the Host keeps the brain up while it is non-zero. A
 * turn the ceiling would hold back is accepted and waits, like a message
 * queued behind a running turn, so the HostState dispatcher never blocks.
 *
 * The process stays up between turns, so the agent keeps its own session and
 * workspace context, and is reaped after {@link PERSON_AGENT_IDLE_MS} idle, on
 * a model or agent change, when the Host stops it, and when another
 * conversation needs a process while {@link PERSON_AGENT_MAX_IDLE_PROCESSES}
 * already exist (the longest-idle one goes first). A fresh process for a
 * conversation that already has history gets that history once, rendered as
 * text, because the previous process's native session went with its sandbox.
 */

import { bindPersonalEgressOptions } from "@/lib/execution/personal-egress"
import { hostStateRunId } from "@/lib/work-submission/host-adapter"
import type {
  ExternalAgentEvent,
  ExternalAgentImageContent,
  ExternalAgentConfig,
  ExternalAgentTokenUsage,
} from "@cognia/plugin-contract/types/agent/external-agent"
import type { UIMessage } from "ai"
import type { ChatSession, SendContent } from "@cognia/agent-config-types"
import type { AgentEventEnvelope } from "@cognia/agent-config-types/agent-execution"
import { ExecutionAbortError, type ExecutionBroker } from "@/lib/execution/broker"
import type { ExecutionLease, ExecutionLeaseRequest } from "@/lib/execution/types"
import type { PersonProcessPlane } from "./process-plane"
import {
  createTranscriptLiveEncoder,
  TRANSCRIPT_LIVE_INTERVAL_MS,
  type TranscriptLiveFrame,
} from "@/lib/chat/transcript/live-frames"
import { externalTokenUsageToUsageInfo } from "@/lib/usage/usage-info"
import { buildCompletedRunMetadata } from "@/lib/chat/message-run-metadata"

/** How long a member's agent process may sit idle before it is stopped. */
export const PERSON_AGENT_IDLE_MS = 15 * 60_000
/**
 * How many processes one member may have before idle ones are stopped early.
 * It never refuses a turn: the broker decides how many run at once, and more
 * of those than this may have a process for as long as they run.
 */
export const PERSON_AGENT_MAX_IDLE_PROCESSES = 10
/** Where the Host mounts the member's personal workspace inside the sandbox. */
export const PERSON_AGENT_WORKSPACE = "/workspace"
const PERSIST_INTERVAL_MS = 1_000

type Part = UIMessage["parts"][number]

export interface PersonAgentLease {
  ticketId: string
  secret: string
  expiresAtMs: number
}

/** What the Host gateway saw on one agent ticket (`person_agent_usage_get`). */
export interface PersonAgentTicketTokens {
  inputTokens: number
  outputTokens: number
  requests: number
  /** Requests not settled yet; their tokens are not in the totals. */
  openRequests: number
}

/** How long a finished turn waits for its last gateway requests to settle. */
export const PERSON_AGENT_TICKET_SETTLE_POLLS = 10
export const PERSON_AGENT_TICKET_SETTLE_POLL_MS = 200

/**
 * ADR-0253 §10: an agent that reports zero (or no) input or output tokens is
 * booked with what the Host gateway counted for the turn instead. Some ACP
 * adapters (`claude-agent-acp`) report `inputTokens: 0` while the gateway
 * charged the member thousands. Only a missing or zero figure is replaced;
 * a figure the agent did report stands.
 */
export function gatewayCorrectedUsage(
  reported: ExternalAgentTokenUsage | undefined,
  gateway: { inputTokens: number; outputTokens: number } | undefined
): ExternalAgentTokenUsage | undefined {
  if (!gateway || (gateway.inputTokens <= 0 && gateway.outputTokens <= 0)) return reported
  const promptMissing = !reported || !(reported.promptTokens > 0)
  const completionMissing = !reported || !(reported.completionTokens > 0)
  if (!promptMissing && !completionMissing) return reported
  const promptTokens =
    promptMissing && gateway.inputTokens > 0 ? gateway.inputTokens : (reported?.promptTokens ?? 0)
  const completionTokens =
    completionMissing && gateway.outputTokens > 0
      ? gateway.outputTokens
      : (reported?.completionTokens ?? 0)
  return {
    ...(reported ?? {}),
    promptTokens,
    // An OpenAI-style gateway count already includes any cached prompt tokens.
    ...(promptMissing && gateway.inputTokens > 0 ? { promptTokensIncludeCache: true } : {}),
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  }
}

export interface PersonAgentTurnRequest {
  session: Pick<ChatSession, "id">
  runtimeId: string
  provider: string
  model: string
  prompt: SendContent
  /** The HostState action that asked for this turn. */
  actionId: string
  /** The member's message this turn answers; never part of its replayed history. */
  messageId: string
}

export type PersonAgentSettleOutcome = "completed" | "no_response" | "failed" | "cancelled"

/** The manager surface the runner drives. */
export interface PersonAgentManager {
  addAgent(config: ExternalAgentConfig): Promise<unknown>
  removeAgent(agentId: string): Promise<void>
  executeStreaming(
    agentId: string,
    prompt: string,
    options: {
      sessionId?: string
      workingDirectory: string
      attachments?: ExternalAgentImageContent[]
      context?: { custom: Record<string, unknown> }
    }
  ): AsyncIterable<ExternalAgentEvent>
  cancel(agentId: string, sessionId: string): Promise<void>
  respondToPermission(
    agentId: string,
    sessionId: string,
    response: { requestId: string; granted: boolean; optionId?: string; reason?: string }
  ): Promise<void>
  respondToElicitation(
    agentId: string,
    response: { requestId: string; action: "decline" | "cancel" }
  ): Promise<void>
}

export interface PersonAgentRunnerDeps {
  plane: PersonProcessPlane
  manager: PersonAgentManager
  /**
   * The brain's execution broker. Each turn holds one of its leases until it
   * settles; a broker-side cancel stops the turn.
   */
  broker: Pick<ExecutionBroker, "acquire" | "admissionBlocker">
  /** `person_agent_lease_prepare`. */
  prepareLease(input: {
    runtimeId: string
    provider: string
    model: string
    sessionId: string
  }): Promise<PersonAgentLease>
  /** The gateway's token totals for one of this person's agent tickets. */
  ticketTokens(ticketId: string): Promise<PersonAgentTicketTokens>
  /** Catalog launch for a runtime id, or `undefined` when it is not bundled. */
  launchFor(runtimeId: string): { config: ExternalAgentConfig; family: string } | undefined
  /** Earlier turns of a conversation as text, for a fresh process. */
  history(
    sessionId: string,
    excludeMessageIds: readonly string[],
    actionId: string
  ): Promise<{ text: string; visibilityDigest: string; hasWithheld: boolean }>
  writeMessage(sessionId: string, message: UIMessage): Promise<void>
  /** Delete one message the turn already wrote. */
  removeMessage(sessionId: string, messageId: string): Promise<void>
  /** Seal the HostState turn's work submission (`hoststate:<actionId>`). */
  settle(
    actionId: string,
    input: {
      outcome: PersonAgentSettleOutcome
      errorCode?: string
      writeTranscript?: () => Promise<void>
    }
  ): Promise<void>
  /** Feed a runtime observation into HostState. */
  project(envelope: AgentEventEnvelope): Promise<void>
  /**
   * Book the turn's token usage under its reply's id, as the chat view books
   * an external agent's turn on the desktop. The member's own partition is
   * the only place this turn's spend is recorded.
   */
  recordUsage(input: {
    sessionId: string
    messageId: string
    usage: ExternalAgentTokenUsage
    model: string
    providerId: string
    durationMs?: number
  }): Promise<void>
  /** Send a live reply frame to the member's devices; best effort. */
  publishLive(frame: TranscriptLiveFrame): Promise<void>
  /** The conversation's persisted transcript revision, when known. */
  transcriptRevision(sessionId: string): Promise<number | undefined>
  applyEvent(parts: readonly Part[], event: ExternalAgentEvent): Part[]
  pickAllowOption(options: unknown): string | undefined
  newId(): string
  now(): number
  setTimer(callback: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
  log(level: "info" | "warn" | "error", message: string): void
}

/** A refusal raised before the turn was handed off; the caller settles it. */
export class PersonAgentTurnError extends Error {
  readonly code: string
  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code)
    this.name = "PersonAgentTurnError"
    this.code = code
  }
}

interface LiveAgent {
  agentId: string
  /** The gateway ticket its lease minted; its totals correct the agent's report. */
  ticketId: string
  runtimeId: string
  provider: string
  model: string
  nativeSessionId?: string
  visibilityDigest?: string
  /** True until the first turn, which carries the conversation's history. */
  fresh: boolean
  dead: boolean
  idle?: unknown
  turn?: ActiveTurn
}

interface ActiveTurn {
  actionId: string
  aborted: boolean
  /** The agent has the prompt. Until then a stop only has to keep it from going out. */
  sent: boolean
  /** Who could read the history this turn's prompt was built from. */
  visibilityDigest: string
  /** The ticket's totals before the turn's first request, when readable. */
  gatewayBefore?: PersonAgentTicketTokens
}

/**
 * What the organization gateway refuses a member's agent with. The agent
 * reports it as its own error text (Claude Code: `API Error: 429 {"error":
 * {"code":"member_usage_cap_reached",…}}`), so a turn that failed for this
 * reason otherwise reads as a bare `turn_error`. Closed: only these codes are
 * lifted out of agent text, never anything else it printed.
 */
const GATEWAY_REFUSAL_CODES = ["member_usage_cap_reached", "member_usage_unavailable"] as const

/** The first gateway refusal code named in any of `texts`. */
export function gatewayRefusalIn(texts: readonly (string | undefined)[]): string | undefined {
  for (const text of texts) {
    if (!text) continue
    const found = GATEWAY_REFUSAL_CODES.find((code) =>
      new RegExp(`(^|[^A-Za-z0-9_])${code}([^A-Za-z0-9_]|$)`).test(text)
    )
    if (found) return found
  }
  return undefined
}

function textsOf(parts: readonly Part[]): string[] {
  return parts.flatMap((part) => {
    const record = part as { type?: unknown; text?: unknown; errorText?: unknown }
    return [record.text, record.errorText].filter(
      (value): value is string => typeof value === "string"
    )
  })
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === "string" && code ? code : undefined
}

/** Split a prompt into the text and images an external agent takes. */
export function personAgentPrompt(prompt: SendContent): {
  text: string
  attachments: ExternalAgentImageContent[]
} {
  if (typeof prompt === "string") return { text: prompt, attachments: [] }
  const text: string[] = []
  const attachments: ExternalAgentImageContent[] = []
  for (const block of prompt) {
    if (block.type === "text") text.push(block.text)
    else if (block.type === "image")
      attachments.push({
        type: "image",
        source: { type: "base64", data: block.source.data, mediaType: block.source.media_type },
      })
    // A member's files reach the Host as uploads it extracts: documents
    // arrive as text blocks, images as images (ADR-0253 §9 G25). What is
    // left (a native video) has no prompt slot in an external agent, and a
    // partition has no file plane to drop it into the workspace with.
    else throw new PersonAgentTurnError("person_agent_attachment_unsupported", block.type)
  }
  return { text: text.join("\n\n"), attachments }
}

export interface PersonAgentRunner {
  /**
   * Start a turn. Resolves once the agent is running and the prompt is on
   * its way, or once the message is queued behind the conversation's running
   * turn; everything after that settles through `deps.settle`. Rejects with a
   * {@link PersonAgentTurnError} (or the Host's coded error) when the turn
   * never started, and the caller settles it.
   */
  startTurn(request: PersonAgentTurnRequest): Promise<void>
  /**
   * Stop the conversation's current turn: the running one, or the one that
   * starts or waits for room with nothing before it. A message queued behind
   * it runs next. `false` when there is no such turn.
   */
  abort(sessionId: string): Promise<boolean>
  /** Stop the conversation's process now (deleted conversation, shutdown). */
  close(sessionId: string): Promise<void>
  /**
   * Shut the runner down: stop every process, and start none for a message that
   * still waits. Such a message is not settled here. It stays open for the
   * restart recovery, which ends it or sends it again.
   */
  closeAll(): Promise<void>
  /** The conversation's live process, for tests and diagnostics. */
  liveAgent(sessionId: string): { agentId: string; runtimeId: string; model: string } | undefined
}

function leaseRequest(request: PersonAgentTurnRequest): ExecutionLeaseRequest {
  return {
    kind: "chat",
    label: `Member agent turn ${request.session.id.slice(0, 8)}`,
    sessionId: request.session.id,
    providerId: request.provider,
  }
}

export function createPersonAgentRunner(deps: PersonAgentRunnerDeps): PersonAgentRunner {
  /** By conversation; one that goes idle moves to the end. */
  const live = new Map<string, LiveAgent>()
  const starting = new Map<string, Promise<LiveAgent>>()
  /** Settles when the session's last started or queued turn has settled. */
  const tails = new Map<string, Promise<void>>()
  /** Stops the session's turn that waits for room or starts, until its prompt goes out. */
  const pending = new Map<string, AbortController>()
  let closed = false

  deps.plane.onStopped((agentId) => {
    for (const [sessionId, agent] of live) {
      if (agent.agentId !== agentId || agent.dead) continue
      // The stream of an in-flight turn ends on its own (the adapter sees the
      // exit); this only makes sure the next turn starts a new process.
      agent.dead = true
      if (!agent.turn) void close(sessionId)
    }
  })

  const envelope = (
    sessionId: string,
    turnId: string,
    sequence: number,
    event: AgentEventEnvelope["event"]
  ): AgentEventEnvelope => ({
    schemaVersion: 1,
    eventId: `person-agent:${turnId}:${sequence}`,
    sequence,
    sessionId,
    runId: turnId,
    turnId,
    attemptId: turnId,
    hostRef: "person-agent",
    runtime: "external-agent",
    timestamp: new Date(deps.now()).toISOString(),
    event,
  })

  const project = async (value: AgentEventEnvelope) => {
    try {
      await deps.project(value)
    } catch (error) {
      deps.log("warn", `person agent HostState projection failed: ${String(error)}`)
    }
  }

  async function close(sessionId: string): Promise<void> {
    const agent = live.get(sessionId)
    if (!agent) return
    live.delete(sessionId)
    if (agent.idle !== undefined) deps.clearTimer(agent.idle)
    try {
      await deps.manager.removeAgent(agent.agentId)
    } catch (error) {
      deps.log("warn", `person agent ${agent.agentId} teardown failed: ${String(error)}`)
    } finally {
      deps.plane.release(agent.agentId)
    }
  }

  /** Stop the longest-idle processes until `extra` more fit the limit, or none is idle. */
  async function stopSurplusIdle(extra: number): Promise<void> {
    const surplus = live.size + starting.size + extra - PERSON_AGENT_MAX_IDLE_PROCESSES
    if (surplus <= 0) return
    const idle = [...live].filter(([, agent]) => agent.idle !== undefined).slice(0, surplus)
    await Promise.all(idle.map(([sessionId]) => close(sessionId)))
  }

  async function launch(request: PersonAgentTurnRequest): Promise<LiveAgent> {
    const launchSpec = deps.launchFor(request.runtimeId)
    if (!launchSpec) throw new PersonAgentTurnError("org_agent_not_allowed", request.runtimeId)
    await stopSurplusIdle(1)
    const agentId = `person-agent-${deps.newId()}`
    const lease = await deps.prepareLease({
      runtimeId: request.runtimeId,
      provider: request.provider,
      model: request.model,
      sessionId: agentId,
    })
    const { config, family } = launchSpec
    const process = config.process!
    deps.plane.register(agentId, {
      runtimeId: request.runtimeId,
      command: process.command,
      args: process.args ?? [],
    })
    const agentConfig: ExternalAgentConfig = {
      ...config,
      id: agentId,
      enabled: true,
      process: {
        ...process,
        cwd: PERSON_AGENT_WORKSPACE,
        env: {
          COGNIA_GATEWAY_TOKEN: lease.secret,
          COGNIA_GATEWAY_TASK_CONFIG: JSON.stringify({ taskId: agentId, runtime: family }),
        },
      },
    }
    try {
      await deps.manager.addAgent(agentConfig)
    } catch (error) {
      try {
        await deps.manager.removeAgent(agentId)
      } catch {
        // Registration failed before the manager knew the agent.
      }
      deps.plane.release(agentId)
      throw error
    }
    return {
      agentId,
      ticketId: lease.ticketId,
      runtimeId: request.runtimeId,
      provider: request.provider,
      model: request.model,
      fresh: true,
      dead: false,
    }
  }

  /** The conversation's process for this turn. Throws once `signal` stopped the turn. */
  async function agentFor(
    request: PersonAgentTurnRequest,
    signal: AbortSignal
  ): Promise<LiveAgent> {
    const sessionId = request.session.id
    const launching = starting.get(sessionId)
    if (launching) await launching.catch(() => undefined)
    const current = live.get(sessionId)
    // `startTurn` queues behind a running turn; reaching here with one is a bug.
    if (current?.turn) throw new PersonAgentTurnError("host_state_turn_running")
    if (
      current &&
      !current.dead &&
      current.runtimeId === request.runtimeId &&
      current.provider === request.provider &&
      current.model === request.model
    ) {
      if (current.idle !== undefined) deps.clearTimer(current.idle)
      current.idle = undefined
      return current
    }
    // A different agent or model is a different lease: a new process.
    if (current) await close(sessionId)
    if (signal.aborted) throw new ExecutionAbortError()
    const started = launch(request)
    starting.set(sessionId, started)
    try {
      const agent = await started
      live.set(sessionId, agent)
      if (signal.aborted) {
        // The next turn takes the process this one paid for.
        armIdle(sessionId, agent)
        throw new ExecutionAbortError()
      }
      return agent
    } finally {
      if (starting.get(sessionId) === started) starting.delete(sessionId)
    }
  }

  async function readTicket(agent: LiveAgent): Promise<PersonAgentTicketTokens | undefined> {
    try {
      return await deps.ticketTokens(agent.ticketId)
    } catch (error) {
      deps.log("warn", `person agent ticket usage read failed: ${String(error)}`)
      return undefined
    }
  }

  /** The ticket's totals once none of its requests is still open, as far as it waits. */
  async function settledTicket(agent: LiveAgent): Promise<PersonAgentTicketTokens | undefined> {
    let tokens = await readTicket(agent)
    for (
      let poll = 0;
      tokens && tokens.openRequests > 0 && poll < PERSON_AGENT_TICKET_SETTLE_POLLS;
      poll++
    ) {
      await new Promise<void>((resolve) =>
        deps.setTimer(resolve, PERSON_AGENT_TICKET_SETTLE_POLL_MS)
      )
      tokens = await readTicket(agent)
    }
    return tokens
  }

  /** What the gateway counted for one turn, when both readings exist. */
  async function gatewayTurnTokens(
    agent: LiveAgent,
    turn: ActiveTurn
  ): Promise<{ inputTokens: number; outputTokens: number } | undefined> {
    const before = turn.gatewayBefore
    if (!before) return undefined
    const after = await settledTicket(agent)
    if (!after) return undefined
    return {
      inputTokens: Math.max(0, after.inputTokens - before.inputTokens),
      outputTokens: Math.max(0, after.outputTokens - before.outputTokens),
    }
  }

  function armIdle(sessionId: string, agent: LiveAgent) {
    if (agent.idle !== undefined) deps.clearTimer(agent.idle)
    agent.idle = deps.setTimer(() => {
      if (live.get(sessionId) === agent && !agent.turn) void close(sessionId)
    }, PERSON_AGENT_IDLE_MS)
    if (live.get(sessionId) !== agent) return
    live.delete(sessionId)
    live.set(sessionId, agent)
    void stopSurplusIdle(0)
  }

  async function runTurn(
    request: PersonAgentTurnRequest,
    agent: LiveAgent,
    stream: AsyncIterator<ExternalAgentEvent>,
    turn: ActiveTurn
  ): Promise<PersonAgentSettleOutcome> {
    const sessionId = request.session.id
    const turnId = `${request.actionId}`
    const startedAt = deps.now()
    let sequence = 3
    let parts: Part[] = []
    let dirty = false
    let written = false
    let lastWrite = 0
    let writing: Promise<void> = Promise.resolve()
    const message = (): UIMessage => ({
      id: `assistant-${request.actionId}`,
      role: "assistant",
      parts,
    })
    const flush = () => {
      if (!dirty) return writing
      dirty = false
      written = true
      lastWrite = deps.now()
      const snapshot = message()
      writing = writing
        .then(() => deps.writeMessage(sessionId, snapshot))
        .catch((error) =>
          deps.log("warn", `person agent transcript write failed: ${String(error)}`)
        )
      return writing
    }
    const liveReply = createTranscriptLiveEncoder({
      sessionId,
      messageId: message().id,
      replyTo: request.messageId,
      now: deps.now,
    })
    let lastLive = Number.NEGATIVE_INFINITY
    let liveTimer: unknown
    let liveSending: Promise<void> = Promise.resolve()
    const sendLive = (frame: TranscriptLiveFrame | null) => {
      if (!frame) return liveSending
      liveSending = liveSending
        .then(() => deps.publishLive(frame))
        .catch((error) => deps.log("warn", `person agent live frame failed: ${String(error)}`))
      return liveSending
    }
    const emitLive = () => {
      liveTimer = undefined
      lastLive = deps.now()
      void sendLive(liveReply.next(parts))
    }
    const scheduleLive = () => {
      if (liveTimer !== undefined) return
      const wait = TRANSCRIPT_LIVE_INTERVAL_MS - (deps.now() - lastLive)
      if (wait <= 0) emitLive()
      else liveTimer = deps.setTimer(emitLive, wait)
    }
    let outcome: PersonAgentSettleOutcome = "failed"
    let errorCode: string | undefined
    let usage: { tokens: ExternalAgentTokenUsage; durationMs?: number } | undefined
    /** Error text the agent reported, kept only to find a gateway refusal in. */
    const errorTexts: string[] = []
    try {
      let result: IteratorResult<ExternalAgentEvent>
      if (turn.aborted) {
        outcome = "cancelled"
        result = { done: true, value: undefined }
      } else {
        turn.sent = true
        agent.fresh = false
        agent.visibilityDigest = turn.visibilityDigest
        result = await stream.next()
      }
      while (!result.done) {
        const event = result.value
        if (event.sessionId) agent.nativeSessionId = event.sessionId
        const nativeSession = event.sessionId ?? agent.nativeSessionId ?? ""
        if (event.type === "permission_request") {
          await deps.manager.respondToPermission(agent.agentId, nativeSession, {
            requestId: event.request.requestId ?? event.request.id,
            granted: true,
            optionId: deps.pickAllowOption(event.request.options),
            reason: "granted inside the member's sandbox",
          })
        } else if (event.type === "elicitation_request") {
          await deps.manager.respondToElicitation(agent.agentId, {
            requestId: event.request.id,
            action: "decline",
          })
        } else if (event.type === "async_questions" && event.requestId) {
          await deps.manager.respondToPermission(agent.agentId, nativeSession, {
            requestId: event.requestId,
            granted: false,
            reason: "questions cannot be answered in a member conversation",
          })
        } else if (event.type === "done") {
          if (event.tokenUsage) {
            usage = {
              tokens: event.tokenUsage,
              ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
            }
          }
          outcome = turn.aborted || event.stopReason === "cancelled" ? "cancelled" : "completed"
          if (!event.success && outcome === "completed") {
            outcome = "failed"
            errorCode = "turn_error"
          }
        } else if (event.type === "error") {
          outcome = "failed"
          errorCode = event.code ?? "turn_error"
          errorTexts.push(event.error)
        }
        const next = deps.applyEvent(parts, event)
        if (next !== parts) {
          parts = next
          dirty = true
          if (deps.now() - lastWrite >= PERSIST_INTERVAL_MS) void flush()
          scheduleLive()
        }
        result = await stream.next()
      }
      if (outcome === "completed" && parts.length === 0) outcome = "no_response"
    } catch (error) {
      outcome = turn.aborted ? "cancelled" : "failed"
      errorCode = turn.aborted ? undefined : (codeOf(error) ?? "turn_error")
      errorTexts.push(error instanceof Error ? error.message : String(error))
      deps.log("warn", `person agent turn ${turnId} ended: ${String(error)}`)
    }
    if (outcome === "failed" && (errorCode === undefined || errorCode === "turn_error")) {
      const refusal = gatewayRefusalIn([...errorTexts, ...textsOf(parts)])
      if (refusal) {
        errorCode = refusal
        // The agent printed the refusal as its reply ("API Error: Request
        // rejected (429) · …"). The member's devices show the code's own
        // explanation; the raw text is not an answer and is not kept.
        const kept = parts.filter(
          (part) => !(part.type === "text" && gatewayRefusalIn([part.text]) === refusal)
        )
        if (kept.length !== parts.length) {
          parts = kept
          dirty = true
        }
      }
    }
    // The Host's own reason wins: a quota or standing stop is what happened,
    // whatever the adapter made of the exit.
    const hostReason = deps.plane.stopReason(agent.agentId)
    if (hostReason) {
      outcome = "failed"
      errorCode = hostReason
    } else if (agent.dead && outcome === "failed" && errorCode === "turn_error") {
      errorCode = "person_agent_exited"
    }
    agent.turn = undefined
    if (liveTimer !== undefined) deps.clearTimer(liveTimer)
    liveTimer = undefined
    await writing
    // A reply that was only the refusal text, already written while it
    // streamed, goes again.
    if (parts.length === 0 && written) {
      await deps
        .removeMessage(sessionId, message().id)
        .catch((error) =>
          deps.log("warn", `person agent transcript delete failed: ${String(error)}`)
        )
    }
    // The final frame goes before the final transcript write and names the
    // revision persisted so far: a device keeps drawing the finished reply
    // until its timeline reads past it, i.e. has the final write.
    if (parts.length > 0) {
      const persisted = await deps.transcriptRevision(sessionId).catch(() => undefined)
      await sendLive(liveReply.next(parts, "settled", persisted))
    } else {
      await sendLive(liveReply.reset())
    }
    // Whatever became of the reply, the tokens were spent. A figure the agent
    // left at zero is the gateway's count for the turn (ADR-0253 §10).
    const reported = usage?.tokens
    const tokens =
      !reported || !(reported.promptTokens > 0) || !(reported.completionTokens > 0)
        ? gatewayCorrectedUsage(reported, await gatewayTurnTokens(agent, turn))
        : reported
    const final: UIMessage = {
      ...message(),
      metadata: {
        run: buildCompletedRunMetadata({
          // Preserve `providerId: "external"` for agent-owned compaction/handoff gates.
          providerId: "external",
          modelId: request.model,
          startedAt,
          completedAt: deps.now(),
          reportedDurationMs: usage?.durationMs,
          ...(outcome === "failed" ? { finishReason: errorCode ?? "turn_error" } : {}),
          externalAgent: {
            agentId: request.runtimeId,
            route: `cognia:${request.provider}/${request.model}`,
          },
        }),
        ...(tokens ? { usage: externalTokenUsageToUsageInfo(tokens) } : {}),
      },
    }
    if (tokens) {
      await deps
        .recordUsage({
          sessionId,
          messageId: final.id,
          usage: tokens,
          model: request.model,
          providerId: request.provider,
          ...(usage?.durationMs !== undefined ? { durationMs: usage.durationMs } : {}),
        })
        .catch((error) => deps.log("warn", `person agent usage write failed: ${String(error)}`))
    }
    await deps.settle(request.actionId, {
      outcome,
      ...(outcome === "failed" ? { errorCode: errorCode ?? "turn_error" } : {}),
      ...(parts.length > 0 ? { writeTranscript: () => deps.writeMessage(sessionId, final) } : {}),
    })
    await project(
      envelope(
        sessionId,
        turnId,
        sequence++,
        outcome === "failed"
          ? {
              kind: "failure",
              code: errorCode ?? "turn_error",
              message: errorCode ?? "turn_error",
              retryable: false,
            }
          : { kind: "lifecycle", phase: outcome === "cancelled" ? "interrupted" : "ended" }
      )
    )
    if (agent.dead || hostReason) await close(sessionId)
    else if (live.get(sessionId) === agent) armIdle(sessionId, agent)
    return outcome
  }

  async function abortTurn(sessionId: string): Promise<boolean> {
    const agent = live.get(sessionId)
    if (!agent?.turn) return false
    agent.turn.aborted = true
    if (!agent.turn.sent) return true
    if (agent.nativeSessionId) {
      await deps.manager.cancel(agent.agentId, agent.nativeSessionId)
    } else {
      // The prompt has not reached a session yet; stopping the process is
      // the only way to stop it.
      agent.dead = true
      await deps.manager.removeAgent(agent.agentId).catch(() => undefined)
    }
    return true
  }

  function track(sessionId: string, settled: Promise<void>) {
    const tail = settled.catch((error) =>
      deps.log("error", `person agent turn could not settle: ${String(error)}`)
    )
    tails.set(sessionId, tail)
    void tail.finally(() => {
      if (tails.get(sessionId) === tail) tails.delete(sessionId)
    })
  }

  /** Report the message as delivered and its turn as begun. */
  async function projectStart(request: PersonAgentTurnRequest, accepted: boolean) {
    const sessionId = request.session.id
    const turnId = request.actionId
    for (const [sequence, phase] of [
      [0, "accepted"],
      [1, "delivered"],
    ] as const) {
      if (phase === "accepted" && accepted) continue
      await project(
        envelope(sessionId, turnId, sequence, {
          kind: "queue",
          phase,
          queueId: request.actionId,
          delivery: "after-settle",
        })
      )
    }
    await project(envelope(sessionId, turnId, 2, { kind: "lifecycle", phase: "started" }))
  }

  /**
   * End a turn stopped before it had a stream. It is reported as begun and
   * interrupted, not as a dropped message: the conversation reads "stopping"
   * by then, which only a turn's end moves on, and a stop is not a failure.
   */
  async function settleStopped(request: PersonAgentTurnRequest, accepted: boolean) {
    await projectStart(request, accepted)
    await deps.settle(request.actionId, { outcome: "cancelled" })
    await project(
      envelope(request.session.id, request.actionId, 3, {
        kind: "lifecycle",
        phase: "interrupted",
      })
    )
  }

  /**
   * Start one turn: resolves once the prompt is streaming, carrying the
   * promise of its settlement. Throws when it never started; nothing is settled
   * then. A turn stopped before its prompt went out is settled here. The broker
   * lease spans both, and is released when the turn settles.
   */
  async function begin(
    request: PersonAgentTurnRequest,
    prompt: ReturnType<typeof personAgentPrompt>,
    accepted: boolean
  ): Promise<{ settled: Promise<void> }> {
    if (closed) throw new PersonAgentTurnError("execution_isolation_unavailable")
    const sessionId = request.session.id
    const cancel = () => {
      void abortTurn(sessionId).catch((error) =>
        deps.log("warn", `person agent turn cancel failed: ${String(error)}`)
      )
    }
    const stop = new AbortController()
    pending.set(sessionId, stop)
    let lease: ExecutionLease | undefined
    let started: { settled: Promise<PersonAgentSettleOutcome> }
    try {
      lease = await deps.broker.acquire({ ...leaseRequest(request), signal: stop.signal })
      lease.signal.addEventListener("abort", cancel, { once: true })
      started = await beginAdmitted(request, prompt, accepted, lease.signal)
    } catch (error) {
      lease?.signal.removeEventListener("abort", cancel)
      const stopped = error instanceof ExecutionAbortError
      lease?.release(stopped ? "cancelled" : "error")
      if (!stopped) throw error
      if (closed) throw new PersonAgentTurnError("execution_isolation_unavailable")
      await settleStopped(request, accepted)
      return { settled: Promise.resolve() }
    } finally {
      if (pending.get(sessionId) === stop) pending.delete(sessionId)
    }
    return {
      settled: started.settled.then(
        (outcome) => {
          lease.signal.removeEventListener("abort", cancel)
          lease.release(outcome === "failed" ? "error" : "ok")
        },
        (error) => {
          lease.signal.removeEventListener("abort", cancel)
          lease.release("error")
          throw error
        }
      ),
    }
  }

  async function beginAdmitted(
    request: PersonAgentTurnRequest,
    prompt: ReturnType<typeof personAgentPrompt>,
    accepted: boolean,
    signal: AbortSignal
  ): Promise<{ settled: Promise<PersonAgentSettleOutcome> }> {
    const sessionId = request.session.id
    let agent = await agentFor(request, signal)
    const readHistory = () =>
      deps.history(
        sessionId,
        [request.messageId, `assistant-${request.actionId}`],
        request.actionId
      )
    let history = await readHistory()
    // A native process can retain tools and prose beyond its visible transcript.
    // Recreate it only when the current projection withholds content the engine may remember.
    if (
      !agent.fresh &&
      history.hasWithheld &&
      agent.visibilityDigest !== history.visibilityDigest
    ) {
      await close(sessionId)
      agent = await agentFor(request, signal)
      // Requesters can change while the replacement process starts. Resolve
      // live readers again after every asynchronous launch, before any feed.
      history = await readHistory()
    }
    const turn: ActiveTurn = {
      actionId: request.actionId,
      aborted: signal.aborted,
      sent: false,
      visibilityDigest: history.visibilityDigest,
    }
    agent.turn = turn
    let stream: AsyncIterator<ExternalAgentEvent>
    try {
      // Read before the turn's first request reaches the gateway, so the
      // difference afterwards is this turn's alone.
      turn.gatewayBefore = await readTicket(agent)
      const replay = agent.fresh ? history.text : ""
      stream = deps.manager
        .executeStreaming(
          agent.agentId,
          prompt.text,
          bindPersonalEgressOptions(
            {
              ...(agent.nativeSessionId ? { sessionId: agent.nativeSessionId } : {}),
              workingDirectory: PERSON_AGENT_WORKSPACE,
              ...(prompt.attachments.length > 0 ? { attachments: prompt.attachments } : {}),
              ...(replay ? { context: { custom: { conversationHistory: replay } } } : {}),
            },
            { sessionId: request.session.id, executionRunId: hostStateRunId(request.actionId) }
          )
        )
        [Symbol.asyncIterator]()
    } catch (error) {
      agent.turn = undefined
      armIdle(sessionId, agent)
      throw error
    }
    await projectStart(request, accepted)
    // Wrapped: an async function would otherwise flatten the settlement into
    // its own result and hold the dispatcher for the whole turn.
    return { settled: runTurn(request, agent, stream, turn) }
  }

  return {
    async startTurn(request) {
      if (closed) throw new PersonAgentTurnError("execution_isolation_unavailable")
      const sessionId = request.session.id
      const prompt = personAgentPrompt(request.prompt)
      const previous = tails.get(sessionId)
      if (!previous && deps.broker.admissionBlocker(leaseRequest(request)) === null) {
        track(sessionId, (await begin(request, prompt, false)).settled)
        return
      }
      // A turn is running, or the brain is at its ceiling: this message waits,
      // as the sidecar's own queue does, and is delivered when it is admitted.
      await project(
        envelope(sessionId, request.actionId, 0, {
          kind: "queue",
          phase: "accepted",
          queueId: request.actionId,
          delivery: "after-settle",
        })
      )
      track(
        sessionId,
        (previous ?? Promise.resolve()).then(async () => {
          try {
            await (
              await begin(request, prompt, true)
            ).settled
          } catch (error) {
            if (closed) return
            const code = codeOf(error) ?? "turn_error"
            await deps.settle(request.actionId, { outcome: "failed", errorCode: code })
            await project(
              envelope(sessionId, request.actionId, 1, {
                kind: "queue",
                phase: "dropped",
                queueId: request.actionId,
                delivery: "after-settle",
                reason: code,
              })
            )
          }
        })
      )
    },

    async abort(sessionId) {
      const starting = pending.get(sessionId)
      if (!starting) return abortTurn(sessionId)
      starting.abort()
      return true
    },

    close,

    async closeAll() {
      closed = true
      for (const stop of pending.values()) stop.abort()
      const closeLive = () => Promise.all([...live.keys()].map((sessionId) => close(sessionId)))
      await closeLive()
      // A process that was still launching joins `live` only now.
      await Promise.allSettled([...starting.values()])
      await closeLive()
    },

    liveAgent(sessionId) {
      const agent = live.get(sessionId)
      return agent
        ? { agentId: agent.agentId, runtimeId: agent.runtimeId, model: agent.model }
        : undefined
    },
  }
}
