/**
 * The room runner: character-team orchestration with no React in it
 * (ADR-0177, batch 1).
 *
 * # What moved here and why
 *
 * `hooks/chat/use-team-chat.ts` owned routing, transcript building, round
 * planning, supervisor dispatch, per-member sub-sessions and the streaming
 * mirror, all inside a React hook. That meant a paired phone orchestrated the
 * whole round itself (losing the phone mid-turn abandoned the round) and a
 * headless host, which has no React tree, could not run a team room at all.
 *
 * Everything the hook did is now a method on `RoomRunner`, with IO behind
 * `RoomRunnerDeps` and observers behind `RoomRunnerSinks`. The desktop
 * renderer, the headless Node backend and a node test construct it the same way.
 * The hook is a thin adapter that builds store-backed sinks and forwards.
 *
 * # What did not change
 *
 * The decisions still live in the pure modules they always did:
 * `lib/ai/agent/team/chat-router.ts` (who speaks), `lib/chat/team-transcript.ts`
 * (what each member reads), `lib/ai/agent/team/primary-router.ts` (the smart
 * primary). Members run under one broker lease, one after another or, when
 * the team says `parallel`, all at once over the streaming state keyed by
 * sub-session (`runner-streaming.ts`).
 *
 * # What batch 3 added
 *
 * The room's settings steer the turn: `replyMode` and `mutedMemberIds` go
 * into `routeTurn` and `holdReasonFor`, a composer pick arrives as
 * `targetMemberIds`, the last speaker is sticky for an unaddressed
 * follow-up, a member's `handoffTargets` and `talkativeness` shape the auto
 * rounds, one member can be stopped without stopping the room
 * (`stopMember`), and an auto round waits while the human is typing and
 * stands down once they send.
 */

import { bindPersonalMessageChanges, bindPersonalMessageRun } from "@/lib/execution/personal-marks"
import type { ChatTemplateRun } from "@/lib/chat/template/run"
import type { UIMessage } from "ai"
import {
  automatedTurnMetadata,
  type AutomatedTurnProducer,
} from "@cognia/agent-config-types/automated-turn"
import type { AttachmentManifestEntry } from "@/lib/chat/attachments/dispatch"
import { createDiagnostic } from "@cognia/diagnostics"
import { toDiagnostic } from "@/lib/diagnostics/to-diagnostic"
import { drainProjectHistoryEvidence } from "@/lib/chat/history-evidence-registry"
import {
  applySdkEvent,
  makeUserMessage,
  mergeMemorySourcesIntoLastAssistant,
  mergeProjectClaimSourcesIntoLastAssistant,
  mergeProjectHistorySourcesIntoLastAssistant,
  mergeRetrievalSourcesIntoLastAssistant,
  mergeTwinSourcesIntoLastAssistant,
  mergeWebSearchSourcesIntoLastAssistant,
  type UsageInfo,
} from "@/lib/chat/sdk-message-adapter"
import { shouldGenerateTitle, isPlaceholderTitle } from "@/lib/ai/generation/run-title-task"
import { markTitleFailed, clearTitleRetry } from "@/lib/ai/generation/title-retry"
import { writeAutoSessionTitle } from "@/lib/chat/session-title-writes"
import { smartContentPreview } from "@/lib/ai/generation/smart-preview"
import { resolveMemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import type { ApplyMemoryContextDeps } from "@cognia/memory/retrieve"
import type { TwinRuntimeDepsForBuild as TwinDepsForBuild } from "@/types/modules/ports/retrieval-runtime"
import { attachInteractiveGrounding } from "@/lib/rag/chat-grounding"
import {
  buildDispatchResultsSection,
  buildSupervisorRoster,
  buildSynthesisAddendum,
  MAX_SUPERVISOR_ROUNDS,
  parseDispatches,
  holdReasonFor,
  parseMentions,
  planAutoRound,
  hasHandoffStopToken,
  routeTurn,
  stickyResponderOf,
  stripDispatches,
  stripHandoffStopToken,
  type AutoRoundStop,
  type TeamReply,
} from "@/lib/ai/agent/team/chat-router"
import { canSendMessage, type RecentMessage } from "@/lib/squads/gates/message-guard"
import {
  duplicateTeamResponseIds,
  resolveTeamResponseCap,
  selectPrimaryResponder,
} from "@/lib/ai/agent/team/primary-router"
import {
  buildTeamTranscript,
  textFromParts,
  withRoomRecord,
  type TeamTranscriptMessage,
} from "@/lib/chat/team-transcript"
import type { ContextRef } from "@/lib/chat/mentions/types"
import { resolveTurnContextRefs } from "@/lib/chat/mentions/resolve-mentions"
import { chatMentionResolvers } from "@/lib/chat/mentions/agent-targets"
import {
  carryPromptPreamble,
  chipCitationsOf,
  readPromptPreambleSummary,
  stripPromptPreamble,
  stripPromptPreambleFromContent,
  stripPromptPreambleFromParts,
  type PromptPreambleSummary,
} from "@/lib/chat/prompt-preamble"
import { denialMessageForModel, denialReasonOf } from "@/lib/chat/approval-routing"
import { humanOutboundGrant } from "@/lib/policy/action-review/policy"
import {
  attachRunMetadataToLastAssistant,
  buildCompletedRunMetadata,
  buildRoutingRunMetadata,
} from "@/lib/chat/message-run-metadata"
import { answeredDeployment, answeredRunMetadata } from "@/lib/chat/answered-deployment"
import { unansweredTurnUsageId } from "@/lib/chat/turn-reply"
import type {
  ApprovalDecision,
  ApprovalResponseOptions,
  ChatSession,
  Character,
  ClaudeEvent,
  PendingApproval,
  SendContent,
  SendOptions,
  Team,
  TeamMember,
  MessageReplyTo,
} from "@cognia/agent-config-types"
import {
  subSessionId,
  decodeSubSession,
  isImRoomMemberSessionId,
} from "@/lib/ai/agent/team/session-id"
import {
  isUndeliveredSteer,
  steerBlocksOf,
  steerMetaOf,
  steerTextOf,
  type FollowUpIntent,
  type SteerMessageMeta,
} from "@/lib/chat/steer"
import { prefixReplyContext, readReplyTo } from "@/lib/chat/reply-to"
import {
  senderIdOf,
  tagBranchSiblings,
  tagEditSibling,
  teamBranchGroupId,
} from "@/lib/chat/branch-regen"
import { continuationOwnerOf, visibleThread } from "@/lib/chat/branch-visibility"
import { lastUserMessage } from "@/lib/chat/continuation"
import { SessionCoalescingRegistry } from "@/lib/chat/stream-coalescing"
import { renderWorkingSetForCompaction } from "@/lib/chat/working-set"
import { RunAndCaptureError } from "@/lib/ai/agent/execution/capture-types"
import { sessionEndError } from "@/lib/ai/routing/attempt-failure"
import { routingAttemptPolicy } from "@/lib/ai/routing/attempt-policy"
import { credentialOfSend } from "@/lib/ai/routing/provider-credential"
import { runRoutedAttempts, type RoutedAttempt } from "@/lib/ai/routing/run-attempts"
import { turnCostAuthority } from "@/lib/usage/turn-cost-authority"
import { extractUsage } from "@/lib/usage/usage-info"
import {
  resolveRoomSettings,
  buildRoomInstructionsSection,
  resolveAutoRoundBudget,
} from "./settings"
import { isLocallyOrchestratedRoom, roomKindOf } from "./kind"
import type { ResolvedRoomSettings, RoomTurnRefusal } from "./types"
import { RoomStreamRegistry, type RoomMessagePatch } from "./runner-streaming"
import { deriveMemberActivity } from "./member-activity"
import type { RoomRunnerDeps, RoomRunnerSinks } from "./runner-deps"
import { contextSourcesOf } from "@/lib/ai/agent/execution/contributions/context-sources"

/** A running tool with no result after this long stops being reported as the member's activity. */
export const ACTIVITY_STALE_MS = 90_000
/** A keystroke this recent means the human is mid-sentence, and an auto round waits. */
export const TYPING_WINDOW_MS = 4_000
/** The longest an auto round waits for the human, so a half-typed draft cannot park the room. */
export const TYPING_YIELD_MAX_MS = 20_000
/** How often a waiting auto round re-reads the typing signal and the steer queue. */
export const TYPING_POLL_MS = 250

/** Options for a room send. `sessionId` is required here: the hook resolves
 * the active pane, the RPC arm carries it explicitly. */
export interface RoomSendOptions {
  sessionId: string
  continuationOf?: string
  /** Internal admission notification; never supplied by a remote payload. */
  onAccepted?: (admission?: { replyExpected: boolean }) => void
  onSettled?: (failed: boolean) => void
  /** Internal refusal notification, the counterpart of `onAccepted`. */
  onRefused?: (reason: RoomTurnRefusal) => void
  /** Attachment provenance for the optimistic user message. */
  attachmentManifest?: readonly AttachmentManifestEntry[]
  /** Template provenance retained only on the user transcript row. */
  templateRun?: ChatTemplateRun
  skipPersistUserTurn?: boolean
  /**
   * This turn is the steer queue replaying itself. Like `skipPersistUserTurn`
   * it must not write a second user message, but it IS a genuine user turn.
   */
  steerDrain?: boolean
  /** Stamp an edited replacement into the original user message's branch group. */
  branchTag?: { groupId: string; index: number; ownerId?: string }
  /**
   * Rows already in the room that this turn delivers without writing a new
   * one: a regenerate's question, the follow-ups a steer drain replays.
   * Internal; never supplied by a remote payload.
   */
  turnRows?: TurnRows
  /**
   * What the person picked for a message sent while the room's turn runs
   * (audit F05). A room's turn takes no live input, so either way it waits as
   * its own next turn; one sent as a steer says so on its bubble.
   */
  followUpIntent?: FollowUpIntent
  /** Search sources resolved by the composer before this team turn. */
  webSearchContext?: SendOptions["webSearchContext"]
  /**
   * The message this turn answers (ADR-0177). Stamped as
   * `metadata.replyTo` on the user row and read by the transcript, so every
   * member sees which message the user was answering.
   */
  replyTo?: MessageReplyTo
  /**
   * Who wrote the user turn, when it did not come from this host's own
   * composer. Stamped as `collaboration.author` so `resolveMessageSpeaker`
   * can name the person, and never trusted from a raw client payload.
   */
  author?: { kind: "human"; id: string; displayName?: string; source?: string }
  /**
   * The members the user picked in the composer (ADR-0177), in pick
   * order. Routes above every policy, mute and reply mode included, the way
   * an explicit `@` does. This is how a `manual` team gets its reply.
   */
  targetMemberIds?: readonly string[]
  ephemeralSkillIds?: readonly string[]
  /** What the context envelope carries (`lib/chat/prompt-preamble.ts`). */
  promptPreamble?: PromptPreambleSummary
  /** The records this turn cites, from the composer's sent chips. */
  citations?: readonly ContextRef[]
  /**
   * A turn no person typed (ADR-0249 §6): background results delivered into
   * the room. Its user row is written under `messageId` and stamped
   * `automatedTurnMetadata(producer)`, so a second delivery of the same batch
   * finds the row and is accepted without a second turn. Its member runs carry
   * no person's authority, and it leaves no turn memory and no title. It never
   * queues as a steer: a busy room refuses it with `ROOM_BUSY`.
   */
  automatedTurn?: {
    producer: AutomatedTurnProducer
    messageId: string
    /** Host outbox source runs, never reader authority from a remote payload. */
    personalRunIds?: readonly string[]
  }
}

/** Options for `editAndResend`: a send's, plus where to report files left out. */
export type RoomEditOptions = Omit<
  RoomSendOptions,
  "sessionId" | "branchTag" | "ephemeralSkillIds"
> & {
  /** The filenames the edited row cannot send again, before the turn is accepted. */
  onNotResent?: (filenames: readonly string[]) => void
}

interface SubResolver {
  resolve: () => void
  reject: (err: Error) => void
}
type ResolverMap = Map<string, SubResolver>

interface SubResolverCtx {
  senderId: string
  replyId?: string
  projectId?: string
  startedAt: number
  extraMetadata?: Record<string, unknown>
  postProcessText?: (text: string) => string
  /** What the current attempt was sent with. */
  options: SendOptions
  /** The deployment the member's turn was first sent to. */
  requested: Pick<SendOptions, "provider" | "model">
  attempt?: RoutedAttempt
  /** What the current attempt reported using. */
  usage?: UsageInfo
}

interface PendingBranchTag {
  anchorId: string
  nextIndexByGroup: Map<string, number>
  seenByMember: Map<string, number>
}

/**
 * The rows whose content IS the turn being sent. A member reads that content
 * as its message, so the room record must not hold them a second time.
 */
export interface TurnRows {
  messageIds: readonly string[]
  /** Queued follow-up rows, matched by entry: a drain re-ids the one it moves. */
  steerEntryIds: readonly string[]
}

interface RunCommonArgs {
  session: ChatSession
  sessionId: string
  team: Team
  members: Character[]
  memberByCharId: Map<string, TeamMember>
  roomSettings: ResolvedRoomSettings
  turnId: string
  turnTwinDeps?: TwinDepsForBuild
  turnEmbedding?: number[]
  turnMemoryDeps?: ApplyMemoryContextDeps
  turnUserMessage?: string
  ephemeralSkillIds?: readonly string[]
  turnRows: TurnRows
}

interface RunLinearArgs extends RunCommonArgs {
  content: SendContent
  targets: Character[]
  stopRequests?: Set<string>
}

interface RunMemberArgs {
  session: ChatSession
  sessionId: string
  team: Team
  character: Character
  members: Character[]
  memberByCharId: Map<string, TeamMember>
  sub: string
  sendContent: SendContent
  promptAddendum?: string
  /** Participants' text this turn reads beyond the conversation (the dispatch results). */
  recordAppendix?: string
  messageMetadata?: Record<string, unknown>
  postProcessText?: (text: string) => string
  turnTwinDeps?: TwinDepsForBuild
  turnEmbedding?: number[]
  turnMemoryDeps?: ApplyMemoryContextDeps
  turnUserMessage?: string
  ephemeralSkillIds?: readonly string[]
  /**
   * Set only when `sendContent` is the turn itself: those rows leave the room
   * record. A supervisor's trigger is not the turn, so it reads the question
   * from the record.
   */
  turnRows?: TurnRows
}

/** Neither a drain nor a regenerate writes the user turn a second time. */
function skipsUserTurn(opts: RoomSendOptions): boolean {
  return Boolean(opts.skipPersistUserTurn || opts.steerDrain)
}

const interruption = () => Object.assign(new Error("Interrupted"), { name: "AbortError" })
const isInterruption = (err: unknown): boolean =>
  err instanceof Error && err.message === "Interrupted"

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function visibleSupervisorText(text: string): string {
  const visible = stripDispatches(text)
  const open = visible.search(/<dispatch\b/i)
  if (open >= 0) return visible.slice(0, open).trimEnd()
  const start = visible.lastIndexOf("<")
  return start >= 0 && "<dispatch".startsWith(visible.slice(start).toLowerCase())
    ? visible.slice(0, start).trimEnd()
    : visible
}

function visibleSupervisorParts(parts: UIMessage["parts"]): UIMessage["parts"] {
  const raw = textFromParts(parts)
  if (!raw.includes("<")) return parts
  const visible = visibleSupervisorText(raw)
  if (visible === raw) return parts
  let rawEnd = 0
  let visibleEnd = 0
  return parts.map((part) => {
    if (part.type !== "text") return part
    rawEnd += part.text.length
    const next =
      rawEnd === raw.length ? visible.length : visibleSupervisorText(raw.slice(0, rawEnd)).length
    const text = visible.slice(visibleEnd, next)
    visibleEnd = next
    return { ...part, text }
  })
}

export class RoomRunner {
  private readonly resolvers: ResolverMap = new Map()
  private readonly eventQueues = new Map<string, Promise<void>>()
  private readonly interrupted = new Set<string>()
  private readonly activeTurns = new Map<string, { settledCleanly: boolean }>()
  private readonly acquiredTurns = new Set<string>()
  private readonly drainAfterTurn = new Set<string>()
  /** Member sub-sessions the user stopped on their own, without stopping the room. */
  private readonly memberStops = new Set<string>()
  private readonly streams = new RoomStreamRegistry()
  private readonly coalescing: SessionCoalescingRegistry
  private readonly subCtx = new Map<string, SubResolverCtx>()
  private readonly pendingBranchTags = new Map<string, PendingBranchTag>()
  /**
   * The version of an edited question the running turn continues, keyed by team
   * session. Every message the turn writes is stamped `branchOwnerId` to it, so
   * flipping the navigator to another version hides this turn's replies along
   * with the variant they answer.
   */
  private readonly pendingOwners = new Map<string, string>()
  private readonly pendingWebSearch = new Map<string, SendOptions["webSearchContext"]>()
  /**
   * The user turn this runner last wrote, per room: exactly what was sent (a
   * natively sent video's file is not in the row), its attachment manifest,
   * and the row it belongs to. A regenerate of any other turn rebuilds from
   * that turn's own row.
   */
  private readonly lastUserContent = new Map<
    string,
    {
      messageId: string
      content: SendContent
      manifest: readonly AttachmentManifestEntry[] | undefined
    }
  >()
  /** Per member sub-session: the activity last published and its stale timer. */
  private readonly activity = new Map<
    string,
    { label: string | null; timer: ReturnType<typeof setTimeout> | null }
  >()
  /** Rooms whose current turn is automated: its member runs carry no person's authority. */
  private readonly automatedTurns = new Map<string, readonly string[]>()
  /** Rooms whose reserved turn reached its members, so its end is a turn boundary. */
  private readonly ranTurns = new Set<string>()
  private readonly turnSettledListeners = new Set<(roomId: string) => void>()
  /** Transcript writes from outside a turn, serialized per room (`patchMessage`). */
  private readonly transcriptWrites = new Map<string, Promise<unknown>>()
  private readonly supervisorReplies = new Map<string, Map<string, UIMessage["parts"]> | null>()
  private disposed = false

  constructor(
    private readonly deps: RoomRunnerDeps,
    private readonly sinks: RoomRunnerSinks
  ) {
    this.coalescing = new SessionCoalescingRegistry({
      onCommit: (sub) => {
        const roomId = decodeSubSession(sub)?.teamSessionId
        if (roomId && this.sinks.messages.isOpen(roomId)) {
          this.sinks.messages.commit(roomId, this.streams.compose(roomId))
        }
      },
      onPersist: (sub) => {
        const roomId = decodeSubSession(sub)?.teamSessionId
        if (!roomId) return
        void this.deps.db
          .persistMessages(roomId, this.streams.compose(roomId))
          .catch((err) => console.error("team debounced persistMessages failed", err))
      },
      persistDelayMs: this.deps.persistDelayMs,
    })
  }

  /** Flush pending streaming writes and forget every room. */
  dispose(): void {
    this.disposed = true
    for (const entry of this.activity.values()) if (entry.timer) clearTimeout(entry.timer)
    this.activity.clear()
    this.coalescing.flushAllPersist()
    this.coalescing.clear()
    this.streams.clear()
    this.supervisorReplies.clear()
  }

  // ---- Event intake ------------------------------------------------------

  /**
   * Feed one sidecar event. Events are serialized per member sub-session: a
   * result event persists before `session_ended` resolves the member turn,
   * and without the queue the orchestration could read the transcript while
   * the sealed reply was still absent from it.
   */
  handleEvent(evt: ClaudeEvent): void {
    const key =
      typeof (evt as { sessionId?: unknown }).sessionId === "string"
        ? (evt as { sessionId: string }).sessionId
        : "__nosession__"
    const tail = (this.eventQueues.get(key) ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.applyEvent(evt))
      .catch((err) => {
        console.error("team handleEvent failed", err)
      })
    this.eventQueues.set(key, tail)
    void tail.finally(() => {
      if (this.eventQueues.get(key) === tail) this.eventQueues.delete(key)
    })
  }

  // ---- Public actions ----------------------------------------------------

  async send(content: SendContent, opts: RoomSendOptions): Promise<void> {
    const status = this.sinks.status.get(opts.sessionId)
    if (
      !skipsUserTurn(opts) &&
      !opts.branchTag &&
      !opts.automatedTurn &&
      (status === "streaming" || status === "awaiting_approval")
    ) {
      return this.sendTurn(content, opts)
    }
    return this.reserveTurn(opts.sessionId, () => this.sendTurn(content, opts))
  }

  private async reserveTurn(sessionId: string, run: () => Promise<void>): Promise<void> {
    if (
      this.activeTurns.has(sessionId) ||
      ["streaming", "awaiting_approval"].includes(this.sinks.status.get(sessionId) ?? "")
    ) {
      throw Object.assign(new Error("ROOM_BUSY"), { code: "ROOM_BUSY" })
    }
    const owner = { settledCleanly: false }
    this.activeTurns.set(sessionId, owner)
    this.interrupted.delete(sessionId)
    try {
      await run()
      owner.settledCleanly = this.drainAfterTurn.has(sessionId) && !this.interrupted.has(sessionId)
    } finally {
      if (this.acquiredTurns.delete(sessionId)) this.deps.execution.releaseChatLease(sessionId)
      this.pendingBranchTags.delete(sessionId)
      this.pendingOwners.delete(sessionId)
      this.pendingWebSearch.delete(sessionId)
      this.activeTurns.delete(sessionId)
      if (this.drainAfterTurn.delete(sessionId)) this.drainSteerInto(sessionId)
      // After the steer drain decided: a person's queued turn goes first.
      if (this.ranTurns.delete(sessionId)) this.emitTurnSettled(sessionId)
    }
  }

  // ---- The room as other writers see it (ADR-0252 §4) --------------------

  /**
   * Called when a room's turn ends, after its steer queue was replayed (a
   * replay that started a new turn ends it later). The ADR-0249 delivery
   * path drains a room's background results here. Returns an unsubscribe.
   */
  onTurnSettled(listener: (roomId: string) => void): () => void {
    this.turnSettledListeners.add(listener)
    return () => {
      this.turnSettledListeners.delete(listener)
    }
  }

  private emitTurnSettled(roomId: string): void {
    for (const listener of [...this.turnSettledListeners]) {
      try {
        listener(roomId)
      } catch (err) {
        console.error("room turn-settled listener failed", err)
      }
    }
  }

  /** No turn of the room runs here and no steer waits: an automated turn may start. */
  isIdle(roomId: string): boolean {
    return (
      !this.activeTurns.has(roomId) &&
      !["streaming", "awaiting_approval"].includes(this.sinks.status.get(roomId) ?? "") &&
      this.sinks.steer.queue(roomId).length === 0
    )
  }

  /** The room's transcript as this host holds it now, a turn's unsaved output included. */
  async readMessages(roomId: string): Promise<UIMessage[]> {
    await this.transcriptWrites.get(roomId)
    if (this.streams.baseOf(roomId) !== null) return this.streams.compose(roomId)
    return this.sinks.messages.read(roomId) ?? (await this.deps.db.listMessages(roomId))
  }

  /** `messages` as the room shows them, without the versions it hides. */
  private visibleRows(session: ChatSession, messages: UIMessage[]): UIMessage[] {
    return visibleThread(
      messages,
      this.sinks.messages.activeBranches(session.id) ?? session.activeBranchByGroup ?? {}
    )
  }

  /**
   * Change one message of the room's transcript from outside a turn, the one
   * way to do so while this runner writes the room: mid-turn the patch is kept
   * by the stream registry, so no member's event or fold puts the old message
   * back. Serialized per room. Resolves `false` when the room holds no such
   * message.
   */
  patchMessage(roomId: string, messageId: string, apply: RoomMessagePatch): Promise<boolean> {
    const write = (this.transcriptWrites.get(roomId) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.applyPatch(roomId, messageId, apply))
    const tail = write.catch(() => false)
    this.transcriptWrites.set(roomId, tail)
    void tail.finally(() => {
      if (this.transcriptWrites.get(roomId) === tail) this.transcriptWrites.delete(roomId)
    })
    return write
  }

  private async applyPatch(
    roomId: string,
    messageId: string,
    apply: RoomMessagePatch
  ): Promise<boolean> {
    const { deps, sinks } = this
    const isOpen = sinks.messages.isOpen(roomId)
    // A turn that has not streamed yet seeds its base here, as its first
    // event would, so the patch is in the base that event reads.
    if (this.activeTurns.has(roomId) && this.streams.baseOf(roomId) === null) {
      this.streams.setBase(
        roomId,
        isOpen
          ? (sinks.messages.read(roomId) ?? (await deps.db.listMessages(roomId)))
          : await deps.db.listMessages(roomId)
      )
    }
    if (this.streams.patch(roomId, messageId, apply)) {
      const composed = this.streams.compose(roomId)
      if (!composed.some((message) => message.id === messageId)) return false
      if (isOpen) sinks.messages.commit(roomId, composed)
      await deps.db.persistMessages(roomId, composed)
      return true
    }
    const held = sinks.messages.read(roomId)
    const current = held ?? (await deps.db.listMessages(roomId))
    const index = current.findIndex((message) => message.id === messageId)
    if (index < 0) return false
    const next = apply(current[index]!)
    if (next === current[index]) return true
    const list = [...current]
    list[index] = next
    if (held) sinks.messages.commit(roomId, list)
    await deps.db.persistMessages(roomId, list)
    return true
  }

  /**
   * The one door a turn takes into this runner (ADR-0252): only a room
   * `isLocallyOrchestratedRoom` names is driven here. A shared room's writes
   * are the collaboration server's, so it is refused before anything is
   * queued, steered or rewritten, and so is a session that is no team room.
   */
  private async admitLocalRoom(
    sessionId: string,
    onRefused?: (reason: RoomTurnRefusal) => void
  ): Promise<ChatSession | null> {
    const session = await this.deps.db.getSession(sessionId)
    if (isLocallyOrchestratedRoom(session)) return session ?? null
    const reason: RoomTurnRefusal =
      roomKindOf(session) === "shared" ? "roomRunsOnServer" : "teamSessionMissing"
    this.sinks.diagnostic(
      sessionId,
      createDiagnostic(reason, { source: "agent-team", meta: { sessionId } })
    )
    onRefused?.(reason)
    return null
  }

  /** `admitted` holds the local room already checked for this send, regenerate or edit. */
  private async sendTurn(
    content: SendContent,
    opts: RoomSendOptions,
    admitted?: ChatSession
  ): Promise<void> {
    const { sessionId } = opts
    const { deps, sinks } = this

    if (deps.execution.isAtCapacity("ai-turn", sessionId)) {
      console.warn("room send blocked: concurrent stream cap reached", { sessionId })
      return
    }

    const owner = this.activeTurns.get(sessionId)
    const arrivedWhile = sinks.status.get(sessionId)
    const ephemeralSkillIds =
      !opts.branchTag && !opts.automatedTurn && opts.ephemeralSkillIds?.length
        ? [...opts.ephemeralSkillIds]
        : undefined
    const session = admitted ?? (await this.admitLocalRoom(sessionId, opts.onRefused))
    if (!session?.teamId) return

    // A delivery already written is accepted again without a second turn.
    const automated = opts.automatedTurn
    if (automated) {
      const held = await this.readMessages(sessionId)
      if (held.some((message) => message.id === automated.messageId)) {
        opts.onAccepted?.({ replyExpected: false })
        return
      }
    }

    // Steer instead of a concurrent orchestration loop: a fresh user turn
    // while THIS room is still streaming would start a second orchestrator
    // over half-written state. Queue it and replay once the turn settles.
    if (!skipsUserTurn(opts)) {
      if (arrivedWhile === "streaming" || arrivedWhile === "awaiting_approval") {
        // Past the attachments, as direct chat queues a steer: an extracted
        // document is a text block too, and is not what the user typed.
        const attachmentCount = opts.attachmentManifest?.length ?? 0
        const text = steerTextOf(content, attachmentCount)
        const blocks = steerBlocksOf(content, attachmentCount)
        if (!text && blocks.length === 0) return
        if (this.disposed || this.interrupted.has(sessionId)) return
        const status = sinks.status.get(sessionId)
        if (owner !== this.activeTurns.get(sessionId)) {
          if (!owner?.settledCleanly || status !== "idle" || !this.isIdle(sessionId)) return
          return this.reserveTurn(sessionId, () =>
            this.sendTurn(content, { ...opts, ephemeralSkillIds }, session)
          )
        }
        if (status !== "streaming" && status !== "awaiting_approval") return
        const entryId = crypto.randomUUID()
        // A room's turn takes no live input: a message asked to steer it waits
        // as the next turn like a queued one, and its bubble says why.
        const intent: FollowUpIntent = opts.followUpIntent ?? "queue"
        const steerMeta: SteerMessageMeta = {
          entryId,
          state: "queued",
          intent,
          ...(intent === "steer" ? { fallback: "runtime" as const } : {}),
        }
        const steerRefs = referenceMetadata(content, opts)
        const optimistic = withMetadata(
          makeUserMessage(content, undefined, opts.attachmentManifest),
          {
            senderKind: "user",
            steer: steerMeta,
            ...targetMetadata(opts),
            ...replyMetadata(opts),
            ...steerRefs,
            ...authorMetadata(opts),
            ...(opts.templateRun ? { templateRun: opts.templateRun } : {}),
          }
        )
        sinks.steer.appendMessage(sessionId, optimistic)
        sinks.steer.enqueue(sessionId, {
          id: entryId,
          text,
          blocks: blocks.length > 0 ? blocks : undefined,
          intent,
          ...(intent === "steer" ? { fallback: "runtime" as const } : {}),
          ...(opts.attachmentManifest?.length
            ? {
                attachmentManifest: opts.attachmentManifest.map(
                  ({ original: _original, ...entry }) => entry
                ),
              }
            : {}),
          webSearchContext: opts.webSearchContext,
          ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
          // The members it was addressed to go with it, or a follow-up to one
          // member of a `mention_only` or manual room reaches nobody.
          ...(opts.targetMemberIds?.length ? { targetMemberIds: [...opts.targetMemberIds] } : {}),
          ...(ephemeralSkillIds ? { ephemeralSkillIds } : {}),
          // The queue copy is what a replay forwards when this device is not
          // the writer — e.g. a companion's drained `room_send`, whose host
          // row is built from the RPC fields alone.
          ...(steerRefs.mentions ? { citations: steerRefs.mentions } : {}),
          ...(steerRefs.promptPreamble ? { promptPreamble: steerRefs.promptPreamble } : {}),
        })
        opts.onAccepted?.({ replyExpected: false })
        return
      }
    }

    if (opts.webSearchContext) this.pendingWebSearch.set(sessionId, opts.webSearchContext)
    else this.pendingWebSearch.delete(sessionId)
    const team = await deps.db.getTeam(session.teamId)
    if (!team) {
      sinks.diagnostic(
        sessionId,
        createDiagnostic("teamMissing", {
          source: "agent-team",
          meta: { sessionId, extra: { teamId: session.teamId } },
        })
      )
      return
    }

    if (this.interrupted.has(sessionId)) return
    sinks.members.clearStopRequestsFor(sessionId)

    const memberIds = team.members.map((m) => m.characterId)
    const members = await deps.db.listCharactersByIds(memberIds)
    const memberByCharId = new Map<string, TeamMember>(team.members.map((m) => [m.characterId, m]))
    // Routing, the twin embedding, `@member` parsing and memory all key off what
    // the user typed — never off a referenced document in front of it, an
    // attached file's extracted text (a text block ahead of the typed one), or
    // a fetched page after it.
    let userText = stripPromptPreamble(steerTextOf(content, opts.attachmentManifest?.length ?? 0))

    // Embed the user message ONCE per turn so twin-bound members can share the
    // same query vector, and build the memory read deps once for the same reason.
    let turnTwinDeps: TwinDepsForBuild | undefined
    let turnEmbedding: number[] | undefined
    let turnMemoryDeps: ApplyMemoryContextDeps | undefined
    const roomSettings = resolveRoomSettings(session)
    if (this.interrupted.has(sessionId)) return
    // A turn must be admitted by the execution broker before
    // any member starts. A quota or lease refusal is an actual rejection.
    const turnCwd = await deps.execution.resolveEffectiveCwdForSession(session).catch(() => null)
    try {
      await deps.execution.acquireChatLease({
        sessionId,
        projectId: session.projectId,
        label: session.title || team.name || `#${sessionId.slice(0, 8)}`,
        kind: "team",
        slotKey: deps.execution.slotKeyForTurn({
          executionContext: session.executionContext,
          effectiveCwd: turnCwd,
        }),
        onCancel: () => {
          this.interrupted.add(sessionId)
          void this.interruptTurn(sessionId)
        },
      })
      this.acquiredTurns.add(sessionId)
    } catch (leaseErr) {
      sinks.diagnostic(
        sessionId,
        toDiagnostic(leaseErr, { source: "agent-team", meta: { sessionId } })
      )
      throw leaseErr
    }
    if (this.interrupted.has(sessionId)) return

    // No personal reader exists for an automated turn, including its shared
    // embedding. Keep the raw row with the Host-derived source marks, while
    // only its projection is used as model input.
    const automatedHistory = automated
      ? await deps.ai.preparePersonalDerivedHistory(
          sessionId,
          [{ id: automated.messageId, content }],
          { sessionId, runIds: automated.personalRunIds ?? [], executionRunId: "" }
        )
      : undefined
    const automatedMetadata = (
      automatedHistory?.messages[0] as
        | {
            metadata?: Record<string, unknown>
          }
        | undefined
    )?.metadata

    // 1. Persist the user turn first, tagging it as a "user" sender.
    let instantPreviewTitle: string | undefined
    const turnRows: TurnRows = {
      messageIds: [...(opts.turnRows?.messageIds ?? [])],
      steerEntryIds: opts.turnRows?.steerEntryIds ?? [],
    }
    // Any turn but an edit's continues the version on screen.
    const before = await this.readMessages(sessionId)
    const branchOwnerId = continuationOwnerOf(this.visibleRows(session, before))
    if (branchOwnerId === undefined) this.pendingOwners.delete(sessionId)
    else this.pendingOwners.set(sessionId, branchOwnerId)
    if (!skipsUserTurn(opts)) {
      const userMsg = withMetadata(
        makeUserMessage(content, automated?.messageId, opts.attachmentManifest),
        {
          senderKind: "user",
          ...(automated ? automatedTurnMetadata(automated.producer) : {}),
          ...(opts.continuationOf ? { continuationOf: opts.continuationOf } : {}),
          ...targetMetadata(opts),
          ...(opts.templateRun ? { templateRun: opts.templateRun } : {}),
          ...replyMetadata(opts),
          ...referenceMetadata(content, opts),
          ...authorMetadata(opts),
          ...automatedMetadata,
        }
      )
      if (opts.branchTag) {
        ;(userMsg as { metadata?: Record<string, unknown> }).metadata = {
          ...((userMsg as { metadata?: Record<string, unknown> }).metadata ?? {}),
          branchGroupId: opts.branchTag.groupId,
          branchIndex: opts.branchTag.index,
          ...(opts.branchTag.ownerId !== undefined
            ? { branchOwnerId: opts.branchTag.ownerId }
            : {}),
        }
        sinks.messages.setActiveBranch(sessionId, opts.branchTag.groupId, userMsg.id)
        // Everything this turn appends belongs to the replacement variant —
        // stamp it as the owner so the other sibling keeps its own tail.
        this.pendingOwners.set(sessionId, userMsg.id)
      } else if (branchOwnerId !== undefined) {
        ;(userMsg as { metadata?: Record<string, unknown> }).metadata = {
          ...((userMsg as { metadata?: Record<string, unknown> }).metadata ?? {}),
          branchOwnerId,
        }
      }
      // Unproven derived history keeps its sentinel rather than replacing it
      // with an empty set of marks from an older, unattributed source row.
      const unverifiedSource = (
        automatedMetadata?.personalMarks as
          | import("@cognia/plugin-contract/types/execution/acting-identity").PersonalMarkV1[]
          | undefined
      )?.some(
        (mark) =>
          mark.person.kind === "service" && mark.person.ref === "unverified-personal-history"
      )
      if (automated?.personalRunIds?.length && !unverifiedSource)
        bindPersonalMessageRun(userMsg.id, automated.personalRunIds)
      turnRows.messageIds = [userMsg.id]
      const after = [...before, userMsg]
      sinks.messages.commit(sessionId, after)
      this.lastUserContent.set(sessionId, {
        messageId: userMsg.id,
        content,
        manifest: opts.attachmentManifest,
      })
      try {
        await deps.db.persistMessages(sessionId, after)
        await deps.db.touchSession(sessionId)
        if (isPlaceholderTitle(session.title)) {
          const title = smartContentPreview(stripPromptPreambleFromContent(content), 40)
          if (
            title &&
            (await writeAutoSessionTitle(sessionId, title, { update: deps.db.updateSession }))
          ) {
            instantPreviewTitle = title
          }
        }
      } catch (err) {
        sinks.diagnostic(
          sessionId,
          toDiagnostic(err, { source: "agent-team", meta: { sessionId } })
        )
        return
      }
    }

    if (this.interrupted.has(sessionId)) return
    // Clear any stale error BEFORE flipping to streaming: setError(null) resets
    // status to idle, so the reverse order would strand the run status.
    sinks.status.setError(sessionId, null)
    sinks.status.set(sessionId, "streaming")
    if (automated) this.automatedTurns.set(sessionId, automated.personalRunIds ?? [])
    // 2. Branch on orchestration. Supervisor has its own multi-round loop.
    try {
      if (automatedHistory) {
        content = automatedHistory.messages[0].content
        userText = stripPromptPreamble(steerTextOf(content, 0))
      }
      const routeOptions = {
        mutedMemberIds: roomSettings.mutedMemberIds,
        explicitTargetIds: opts.targetMemberIds,
        replyMode: roomSettings.replyMode,
      }
      let targets: Character[]
      let supervisor: Character | undefined
      let replyExpected = false
      try {
        targets = routeTurn(team, members, userText, undefined, routeOptions)
        if (holdReasonFor(team, targets, routeOptions)) {
          sinks.status.set(sessionId, "idle")
          return
        }
        if (targets.length === 0) {
          if (team.orchestration !== "supervisor") {
            sinks.status.set(sessionId, "idle")
            return
          }
          supervisor = members.find((member) => member.id === team.supervisorCharacterId)
          if (!supervisor) {
            const code = team.supervisorCharacterId ? "supervisorNotMember" : "supervisorMissing"
            sinks.diagnostic(
              sessionId,
              createDiagnostic(code, { source: "agent-team", meta: { sessionId } })
            )
            return
          }
        }
        replyExpected = true
      } finally {
        // The user row is already durable even if routing throws.
        opts.onAccepted?.({ replyExpected })
      }
      const turnId = deps.newTurnId()
      if (userText.trim()) {
        turnTwinDeps = await deps.ai.tryBuildRetrievalVectorDeps()
        if (turnTwinDeps) {
          try {
            const result = await deps.ai.generateSafeEmbedding(userText, {
              profileId: "team-chat-shared",
              purpose: "query",
              embedding: turnTwinDeps.embedding,
              vectorBackend: turnTwinDeps.vectorBackend ?? "native",
            })
            turnEmbedding = result.embedding
          } catch {
            turnEmbedding = undefined
          }
        }
        // A room whose memory is switched off never builds the read deps, so no
        // member can recall a private memory into a room it does not belong in.
        if (roomSettings.memory) {
          turnMemoryDeps = await deps.ai.tryBuildMemoryDeps(
            resolveMemoryConfig(sinks.settings.read()?.memory),
            turnTwinDeps
          )
        }
      }
      if (this.interrupted.has(sessionId)) return
      const muted = new Set(roomSettings.mutedMemberIds)
      const picked = (opts.targetMemberIds ?? []).length > 0
      if (
        team.orchestration === "mention_round_robin" &&
        roomSettings.replyMode === "auto" &&
        !picked &&
        parseMentions(userText, members).length === 0
      ) {
        // The smart primary picks among the members the room may pick on its
        // own, and is told who spoke last: a follow-up that names nobody most
        // often continues the exchange the user was just having.
        const candidates = members.filter((member) => !muted.has(member.id))
        const history = sinks.messages.read(sessionId) ?? (await deps.db.listMessages(sessionId))
        const primary = await selectPrimaryResponder({
          client: deps.ai.buildUtilityLlmClient({
            session,
            appSettings: sinks.settings.read(),
            featureId: "team-primary-router",
          }) as never,
          userText,
          members: candidates,
          memberByCharId,
          sticky: stickyResponderOf(history, candidates),
        })
        if (primary) targets = routeTurn(team, members, userText, primary.id, routeOptions)
      }
      const common: RunCommonArgs = {
        session,
        sessionId,
        team,
        members,
        memberByCharId,
        roomSettings,
        turnId,
        turnTwinDeps,
        turnEmbedding,
        turnMemoryDeps,
        turnUserMessage: userText,
        ephemeralSkillIds,
        turnRows,
      }

      if (supervisor) {
        await this.runSupervisorTurn(common, supervisor)
      } else {
        const stopRequests = new Set<string>()
        await this.runLinearTurn({ ...common, content, targets, stopRequests })
        await this.runAutoRounds({ ...common, content, firstRoundTargets: targets, stopRequests })
      }

      // Nobody said an automated turn's text: it is no memory and no title.
      if (automated) return

      // Long-term memory write parity with direct chat. Only on clean completion.
      const finalMessages =
        sinks.messages.read(sessionId) ?? (await deps.db.listMessages(sessionId))
      void deps.ai.runTurnMemory(sessionId, { learn: roomSettings.memory })

      // Conversation-title upgrade, parity with direct chat.
      const settings = sinks.settings.read()
      const titleCfg = settings?.conversationTitle
      const assistantCount = finalMessages.filter((m) => m.role === "assistant").length
      if (
        shouldGenerateTitle({
          titleEnabled: titleCfg?.enabled,
          assistantCount,
          titleAuto: session.titleAuto,
        })
      ) {
        const firstUser = finalMessages.find((m) => m.role === "user")
        const firstAssistant = finalMessages.find((m) => m.role === "assistant")
        const sourceText = firstUser
          ? textFromParts(stripPromptPreambleFromParts(firstUser.parts))
          : userText
        const resultText = firstAssistant ? textFromParts(firstAssistant.parts) : undefined
        const locale = settings?.language
        void deps.ai
          .runTitleTask({
            session,
            appSettings: settings,
            override: titleCfg,
            featureId: "conversation-title",
            sourceText,
            resultText,
            locale,
            currentTitle: instantPreviewTitle ?? session.title,
            dedupKey: sessionId,
            isStillAuto: async () => {
              const fresh = await deps.db.getSession(sessionId).catch(() => undefined)
              return !fresh || fresh.titleAuto !== false
            },
            persist: async (title: string) => {
              await writeAutoSessionTitle(sessionId, title, { update: deps.db.updateSession })
            },
          })
          .then((titleResult) => {
            if (titleResult) clearTitleRetry(sessionId)
            else markTitleFailed(sessionId, { sourceText, resultText, locale })
          })
      }
    } catch (error) {
      sinks.diagnostic(
        sessionId,
        toDiagnostic(error, { source: "agent-team", meta: { sessionId } })
      )
      throw error
    } finally {
      // Seal any coalesced streaming state left by this turn (interrupt and
      // error paths can end mid-stream), then drop the room's stream state so
      // the next turn re-reads a fresh base.
      for (const sub of this.streams.activeSubSessions(sessionId)) {
        const pair = this.coalescing.get(sub)
        pair.commit.flush()
        pair.persist.flush()
        this.coalescing.release(sub)
      }
      this.streams.release(sessionId)
      const hadError = sinks.status.get(sessionId) === "error"
      const wasInterrupted = this.interrupted.has(sessionId)
      this.pendingBranchTags.delete(sessionId)
      this.pendingOwners.delete(sessionId)
      this.pendingWebSearch.delete(sessionId)
      for (const sub of [...this.memberStops]) {
        if (decodeSubSession(sub)?.teamSessionId === sessionId) this.memberStops.delete(sub)
      }
      this.automatedTurns.delete(sessionId)
      this.ranTurns.add(sessionId)
      sinks.status.set(sessionId, "idle")
      sinks.members.clearFor(sessionId)
      sinks.members.clearStopRequestsFor(sessionId)
      if ((!hadError && !wasInterrupted) || sinks.steer.armed.has(sessionId)) {
        this.drainAfterTurn.add(sessionId)
      }
      opts.onSettled?.(hadError || wasInterrupted)
    }
  }

  /** Cancel an in-flight room turn. Aborts the current sub-session and stops issuing new ones. */
  async stop(sessionId: string): Promise<void> {
    this.interrupted.add(sessionId)
    // Release the visible state before waiting for every interrupt ack.
    this.releaseStoppedTurn(sessionId)
    await this.interruptTurn(sessionId)
  }

  /**
   * The local half of a stop: what this device shows of the room's turn. A
   * plain stop discards any queued steer (the user is taking over), and the
   * room reads idle with no member speaking. `stop` calls it before
   * interrupting its own sub-sessions; a companion calls it through
   * `CompanionRoomProjector.markStopped` while the host stops the turn.
   */
  releaseStoppedTurn(sessionId: string): void {
    this.sinks.steer.clear(sessionId)
    this.sinks.steer.armed.delete(sessionId)
    this.sinks.status.set(sessionId, "idle", { turnOutcome: "interrupted" })
    this.sinks.members.clearFor(sessionId)
    this.sinks.members.clearStopRequestsFor(sessionId)
  }

  /**
   * Stop one member without stopping the room (ADR-0177). A member
   * that is mid-reply is interrupted and its partial reply stays; one that
   * has not started yet is skipped when its turn comes. The others go on,
   * and the auto rounds still run.
   */
  async stopMember(sessionId: string, characterId: string): Promise<void> {
    this.sinks.members.requestStop(sessionId, characterId)
    for (const [sub, r] of this.resolvers.entries()) {
      const decoded = decodeSubSession(sub)
      if (decoded?.teamSessionId !== sessionId || decoded.characterId !== characterId) continue
      this.memberStops.add(sub)
      try {
        await this.deps.ipc.interruptSession(sub)
      } catch {
        /* best effort */
      }
      r.reject(interruption())
    }
  }

  /** Cut the running turn short so its settle replays the queued steer. */
  async interruptAndSteer(sessionId: string): Promise<void> {
    if (this.sinks.steer.queue(sessionId).length === 0) return
    this.sinks.steer.armed.add(sessionId)
    this.interrupted.add(sessionId)
    await this.interruptTurn(sessionId)
  }

  /** Replay a session's queued steer NOW, without a turn boundary. */
  flushSteer(sessionId: string): void {
    this.drainSteerInto(sessionId)
  }

  /**
   * Re-issue the most recent user turn. Non-destructive: existing replies
   * become branches, tagged per member.
   *
   * The turn goes again with its files. `onNotResent` receives, before the
   * turn is accepted, the filenames its row cannot send again (a natively sent
   * video, an image whose bytes are gone), for the caller to tell the user.
   */
  async regenerate(
    sessionId: string,
    onAccepted?: RoomSendOptions["onAccepted"],
    onNotResent?: (filenames: readonly string[]) => void,
    onRefused?: (reason: RoomTurnRefusal) => void,
    onSettled?: RoomSendOptions["onSettled"]
  ): Promise<void> {
    return this.reserveTurn(sessionId, () =>
      this.regenerateTurn(sessionId, onAccepted, onNotResent, onRefused, onSettled)
    )
  }

  private async regenerateTurn(
    sessionId: string,
    onAccepted?: RoomSendOptions["onAccepted"],
    onNotResent?: (filenames: readonly string[]) => void,
    onRefused?: (reason: RoomTurnRefusal) => void,
    onSettled?: RoomSendOptions["onSettled"]
  ): Promise<void> {
    const admitted = await this.admitLocalRoom(sessionId, onRefused)
    if (!admitted) return
    const messages = await this.readMessages(sessionId)
    // The last question the room shows. The last one stored may sit on another
    // version of an edited question.
    const anchor = lastUserMessage(this.visibleRows(admitted, messages))
    if (!anchor) return

    const seen = new Map<string, number>()
    const { merged, nextIndexByGroup } = tagBranchSiblings(
      messages,
      messages.indexOf(anchor),
      (m) => {
        const senderId = senderIdOf(m)
        const ord = seen.get(senderId) ?? 0
        seen.set(senderId, ord + 1)
        return teamBranchGroupId(anchor.id, senderId, ord)
      }
    )
    this.sinks.messages.commit(sessionId, merged)
    await this.deps.db.persistMessages(sessionId, merged)

    this.pendingBranchTags.set(sessionId, {
      anchorId: anchor.id,
      nextIndexByGroup,
      seenByMember: new Map(),
    })

    // The turn goes again as it was sent: from the cache when it is the turn
    // this runner last wrote, else rebuilt from its own row, files included,
    // with the manifest that keeps them from reading as the question.
    const cached = this.lastUserContent.get(sessionId)
    let content: SendContent
    let manifest: readonly AttachmentManifestEntry[] | undefined
    if (cached?.messageId === anchor.id) {
      content = cached.content
      manifest = cached.manifest
    } else {
      const { resendableUserTurn } = await import("@/lib/chat/attachments/resend")
      const rebuilt = await resendableUserTurn(anchor.parts)
      content = rebuilt.content
      manifest = rebuilt.manifest
      if (rebuilt.unavailable.length > 0) onNotResent?.(rebuilt.unavailable)
    }
    // Answered by the members it was first addressed to, not by whoever the
    // room would pick on its own.
    const targetMemberIds = targetMemberIdsOf(anchor.metadata)
    await this.sendTurn(
      content,
      {
        sessionId,
        skipPersistUserTurn: true,
        turnRows: { messageIds: [anchor.id], steerEntryIds: [] },
        ...(manifest?.length ? { attachmentManifest: manifest } : {}),
        ...(targetMemberIds.length > 0 ? { targetMemberIds } : {}),
        onAccepted,
        onSettled,
      },
      admitted
    )
  }

  /**
   * Edit a sent user message without destroying the turn below it.
   *
   * Same as the direct-chat edit: plain-text `newContent` (every edit surface
   * drafts the typed text alone) goes with the original's files, read from its
   * row. A caller that builds the blocks passes their `attachmentManifest` and
   * decides the files itself. `onNotResent` receives, before the turn is
   * accepted, the filenames the row cannot send again.
   */
  async editAndResend(
    sessionId: string,
    messageId: string,
    newContent: SendContent,
    options: RoomEditOptions = {}
  ): Promise<void> {
    return this.reserveTurn(sessionId, () =>
      this.editTurn(sessionId, messageId, newContent, options)
    )
  }

  private async editTurn(
    sessionId: string,
    messageId: string,
    newContent: SendContent,
    { onNotResent, ...options }: RoomEditOptions
  ): Promise<void> {
    const admitted = await this.admitLocalRoom(sessionId, options.onRefused)
    if (!admitted) return
    const edited = (await this.readMessages(sessionId)).find((message) => message.id === messageId)
    if (edited?.role !== "user") return
    // The original's files go with a plain-text edit, read before anything is
    // tagged.
    let content: SendContent = newContent
    let attachmentManifest = options.attachmentManifest
    if (typeof newContent === "string" && !attachmentManifest?.length) {
      const { resendableAttachments } = await import("@/lib/chat/attachments/resend")
      const carried = await resendableAttachments(edited.parts)
      if (carried.blocks.length > 0) {
        content = newContent.trim()
          ? [...carried.blocks, { type: "text", text: newContent }]
          : carried.blocks
        attachmentManifest = carried.manifest
      }
      if (carried.unavailable.length > 0) onNotResent?.(carried.unavailable)
    }
    // Reading the files took time. The whole thread is written below, so it is
    // read only now: a message that arrived meanwhile must not be written away.
    const messages = await this.readMessages(sessionId)
    const editedIdx = messages.findIndex((message) => message.id === messageId)
    if (editedIdx < 0) return
    const { merged, groupId, nextIndex, ownerId } = tagEditSibling(messages, editedIdx)
    this.sinks.messages.commit(sessionId, merged)
    await this.deps.db.persistMessages(sessionId, merged)
    // Same carry as the direct-chat edit: the draft is the typed text, so the
    // original envelope and its citations come from the row being replaced.
    const promptPreamble = readPromptPreambleSummary(edited.metadata)
    const citations = chipCitationsOf(edited.metadata)
    // So are the members it was addressed to, unless the edit picks again.
    const targetMemberIds = options.targetMemberIds ?? targetMemberIdsOf(edited.metadata)
    await this.sendTurn(
      carryPromptPreamble(edited.parts, content, attachmentManifest?.length ?? 0),
      {
        ...options,
        ...(attachmentManifest?.length ? { attachmentManifest } : {}),
        ...(promptPreamble ? { promptPreamble } : {}),
        ...(citations.length > 0 ? { citations } : {}),
        ...(targetMemberIds.length > 0 ? { targetMemberIds } : {}),
        sessionId,
        branchTag: { groupId, index: nextIndex, ...(ownerId !== undefined ? { ownerId } : {}) },
      },
      admitted
    )
  }

  /**
   * Approve or deny a tool call on a member sub-session. A deny's reason rides
   * the refusal itself, so the member reads it as the denied call's result.
   */
  async respondToApproval(
    approval: PendingApproval,
    decision: ApprovalDecision,
    options?: ApprovalResponseOptions
  ): Promise<void> {
    // A per-call ask (ADR-0201, an outbound recipient, ADR-0239) never
    // becomes a standing grant.
    if (approval.suppressAlwaysAllowRule && decision === "allow_always") decision = "allow"
    if (decision === "allow_always") {
      await this.sinks.settings.toggleAlwaysAllow(approval.toolName, true)
    }
    const reason = denialReasonOf(decision, options)
    await this.deps.ipc.approveTool(
      approval.sessionId,
      approval.requestId,
      decision === "allow_always" ? "allow" : decision,
      ...(reason ? ([denialMessageForModel(reason)] as const) : ([] as const))
    )
    // An allow on an outbound ask rests on a grant: this call, or the rest of
    // the requester's instruction ("allow for this request").
    const grant =
      approval.outbound && decision !== "deny"
        ? humanOutboundGrant(options?.forRequest, approval.outbound)
        : undefined
    await this.deps.ai.recordChatToolApprovalDecision(approval, decision, grant)
    this.sinks.approvals.clear(approval.requestId)
  }

  // ---- Internals ---------------------------------------------------------

  /**
   * Publish a member's activity string when it changed, and arm a stale
   * timer so a tool whose result never arrives does not pin the label on
   * the member forever. `null` clears both.
   */
  private publishActivity(
    roomId: string,
    characterId: string,
    sub: string,
    label: string | null
  ): void {
    const entry = this.activity.get(sub)
    if ((entry?.label ?? null) === label) return
    if (entry?.timer) clearTimeout(entry.timer)
    if (label === null) {
      this.activity.delete(sub)
      if (entry) this.sinks.members.setActivity(roomId, characterId, null)
      return
    }
    const timer = setTimeout(() => {
      this.activity.delete(sub)
      this.sinks.members.setActivity(roomId, characterId, null)
    }, ACTIVITY_STALE_MS)
    this.activity.set(sub, { label, timer })
    this.sinks.members.setActivity(roomId, characterId, label)
  }

  private drainSteerInto(sessionId: string): void {
    this.sinks.steer.drain(
      sessionId,
      (payload, webSearchContext, replyTo, references, drainedEntryIds) =>
        new Promise<boolean>((resolve) => {
          let accepted = false
          void this.send(payload, {
            sessionId,
            steerDrain: true,
            turnRows: { messageIds: [], steerEntryIds: drainedEntryIds ?? [] },
            webSearchContext,
            ...(replyTo ? { replyTo } : {}),
            ...(references?.attachmentManifest
              ? { attachmentManifest: references.attachmentManifest }
              : {}),
            ...(references?.citations ? { citations: references.citations } : {}),
            ...(references?.promptPreamble ? { promptPreamble: references.promptPreamble } : {}),
            ...(references?.targetMemberIds?.length
              ? { targetMemberIds: references.targetMemberIds }
              : {}),
            ephemeralSkillIds: references?.ephemeralSkillIds,
            onAccepted: () => {
              accepted = true
              resolve(true)
            },
          }).then(
            () => resolve(accepted),
            (error) => {
              this.sinks.diagnostic(
                sessionId,
                toDiagnostic(error, { source: "agent-team", meta: { sessionId } })
              )
              resolve(false)
            }
          )
        })
    )
  }

  /** Interrupt every in-flight sub-session of `roomId` and reject its resolvers. */
  private async interruptTurn(roomId: string): Promise<void> {
    for (const [sub, r] of this.resolvers.entries()) {
      const decoded = decodeSubSession(sub)
      if (decoded?.teamSessionId !== roomId) continue
      try {
        await this.deps.ipc.interruptSession(sub)
      } catch {
        /* best effort */
      }
      r.reject(interruption())
    }
  }

  /**
   * One round of replies. Sequential by default, so each member reads the
   * replies before it. `parallel` starts every member at once over the same
   * base; the streaming registry keeps their partial output apart and folds
   * each reply as it lands.
   */
  private async runLinearTurn(args: RunLinearArgs): Promise<void> {
    const { sessionId, targets } = args
    if (args.team.replyConcurrency === "parallel") {
      await Promise.all(targets.map((character) => this.runOneMember(args, character)))
      return
    }
    for (const character of targets) {
      if (this.interrupted.has(sessionId)) break
      await this.runOneMember(args, character)
    }
  }

  private async runOneMember(args: RunLinearArgs, character: Character): Promise<void> {
    const { sessionId, turnId } = args
    const { sinks } = this
    if (this.interrupted.has(sessionId)) return

    // Per-member stop check: skip this one but keep going.
    if (sinks.members.isStopRequested(sessionId, character.id)) {
      sinks.members.clearStopRequest(sessionId, character.id)
      sinks.members.setStatus(sessionId, character.id, "idle")
      return
    }

    const sub = subSessionId(sessionId, character.id, turnId)
    sinks.members.setStatus(sessionId, character.id, "thinking")

    try {
      await this.runMemberSubSession({
        session: args.session,
        sessionId,
        team: args.team,
        character,
        members: args.members,
        memberByCharId: args.memberByCharId,
        sub,
        sendContent: args.content,
        turnRows: args.turnRows,
        // The handoff protocol is between the members. A reader seeing
        // the stop token in a reply is reading our plumbing.
        postProcessText: (text) => {
          if (hasHandoffStopToken(text)) args.stopRequests?.add(character.id)
          return stripHandoffStopToken(text)
        },
        turnTwinDeps: args.turnTwinDeps,
        turnEmbedding: args.turnEmbedding,
        turnMemoryDeps: args.turnMemoryDeps,
        turnUserMessage: args.turnUserMessage,
        ephemeralSkillIds: args.ephemeralSkillIds,
      })
      sinks.members.setStatus(sessionId, character.id, "idle")
    } catch (err) {
      if (isInterruption(err) && this.memberStops.has(sub) && !this.interrupted.has(sessionId)) {
        // The user stopped this one member. Not a fault, and not the room's
        // stop either: the partial reply stays and the round goes on.
        this.memberStops.delete(sub)
        sinks.members.clearStopRequest(sessionId, character.id)
        sinks.members.setStatus(sessionId, character.id, "idle")
        return
      }
      sinks.members.setStatus(sessionId, character.id, "errored")
      sinks.diagnostic(
        sessionId,
        toDiagnostic(err, {
          source: "agent-team",
          meta: { sessionId, extra: { memberName: character.name, characterId: character.id } },
        })
      )
    }
  }

  /**
   * Before an auto round: wait while the human is typing, and stand down if
   * they sent something (a queued steer) or stopped the room. A room that
   * talks over the person composing a reply to it is the thing SillyTavern's
   * group mode taught everyone to switch off, so the wait is the default
   * and bounded by `TYPING_YIELD_MAX_MS`.
   */
  private async yieldToHuman(sessionId: string): Promise<"go" | "taken-over"> {
    const deadline = this.deps.now() + TYPING_YIELD_MAX_MS
    for (;;) {
      if (this.interrupted.has(sessionId)) return "taken-over"
      if (this.sinks.steer.queue(sessionId).length > 0) return "taken-over"
      const typedAt = this.sinks.human.lastTypedAt(sessionId)
      const now = this.deps.now()
      if (typedAt === null || now - typedAt >= TYPING_WINDOW_MS || now >= deadline) return "go"
      await (this.deps.sleep ?? defaultSleep)(TYPING_POLL_MS)
    }
  }

  /**
   * Let the room keep talking when a member hands the floor to a teammate.
   * The decision is `planAutoRound`, kept pure so the three ceilings that
   * stop this thing are testable. `canSendMessage` drops idle acks and
   * duplicate handoffs, the two ways a room burns rounds saying nothing.
   */
  private async runAutoRounds(
    args: Omit<RunLinearArgs, "targets"> & { firstRoundTargets: Character[] }
  ): Promise<void> {
    const { sessionId, team, members, firstRoundTargets } = args
    const stopRequests = args.stopRequests ?? new Set<string>()
    const maxAutoRounds = resolveAutoRoundBudget(team.maxAutoRounds)
    if (maxAutoRounds === 0) return

    const responseCap = resolveTeamResponseCap(team.maxResponses)
    const spokenIds: string[] = firstRoundTargets.map((member) => member.id)
    let lastRoundTargets = firstRoundTargets
    const recentMessages: RecentMessage[] = []

    for (let round = 0; ; round++) {
      if (this.interrupted.has(sessionId)) return

      const replies: TeamReply[] = []
      for (const member of lastRoundTargets) {
        const stopRequested = stopRequests.has(member.id)
        const text = await this.readLastAssistantText(sessionId, member.id)
        if (!text.trim()) {
          if (stopRequested) replies.push({ characterId: member.id, text: "", stopRequested: true })
          continue
        }
        const decision = canSendMessage({
          senderId: member.id,
          content: text,
          now: this.deps.now(),
          recentMessages,
        })
        if (!decision.allow) continue
        recentMessages.push({ senderId: member.id, content: text, createdAt: this.deps.now() })
        replies.push({ characterId: member.id, text, stopRequested })
      }

      const plan = planAutoRound({
        replies,
        members,
        spokenCount: spokenIds.length,
        responseCap,
        round,
        maxAutoRounds,
        spokenIds,
        mutedMemberIds: args.roomSettings.mutedMemberIds,
        slots: args.memberByCharId,
        random: this.deps.random,
      })
      if (plan.targets.length === 0) {
        this.reportChainCapped(sessionId, plan.stop)
        return
      }
      // Only once there is something to run: a room that has finished has
      // nothing to wait for.
      if ((await this.yieldToHuman(sessionId)) === "taken-over") return

      await this.runLinearTurn({ ...args, targets: plan.targets })
      spokenIds.push(...plan.targets.map((member) => member.id))
      lastRoundTargets = plan.targets
    }
  }

  /** Say so when the room was cut off mid-conversation, and only then. */
  private reportChainCapped(sessionId: string, stop: AutoRoundStop | null): void {
    if (stop !== "budget" && stop !== "cap" && stop !== "repeat") return
    this.sinks.diagnostic(
      sessionId,
      createDiagnostic("handoffChainCapped", {
        source: "agent-team",
        meta: { sessionId, extra: { stop } },
      })
    )
  }

  private async runSupervisorTurn(args: RunCommonArgs, supervisor: Character): Promise<void> {
    const { session, sessionId, team, members, memberByCharId, turnId } = args
    const { sinks } = this

    const dispatchedReplies: { name: string; reply: string }[] = []
    const responseCap = resolveTeamResponseCap(team.maxResponses)
    let responseCount = 0
    const seenDispatches = new Set<string>()

    for (let round = 1; round <= MAX_SUPERVISOR_ROUNDS; round++) {
      if (this.interrupted.has(sessionId) || responseCount >= responseCap) return

      const sub = subSessionId(sessionId, supervisor.id, `${turnId}r${round}`)
      const replies = new Map<string, UIMessage["parts"]>()
      let supervisorReplyId: string | undefined
      this.supervisorReplies.set(sub, replies)
      sinks.members.setStatus(sessionId, supervisor.id, "thinking")

      try {
        const roster = round === 1 ? buildSupervisorRoster(members, memberByCharId) : ""
        const synthesisHeader = round === 2 ? buildSynthesisAddendum(dispatchedReplies) : ""
        const dispatchResults = round === 2 ? buildDispatchResultsSection(dispatchedReplies) : ""
        const promptAddendum = [roster, synthesisHeader]
          .filter((s) => s.trim().length > 0)
          .join("\n\n")
        const trigger = round === 1 ? "Respond to the user." : "Synthesize the final reply."

        supervisorReplyId = await this.runMemberSubSession({
          session,
          sessionId,
          team,
          character: supervisor,
          members,
          memberByCharId,
          sub,
          sendContent: trigger,
          promptAddendum,
          recordAppendix: dispatchResults,
          messageMetadata: { supervisorRound: round },
          turnTwinDeps: args.turnTwinDeps,
          turnEmbedding: args.turnEmbedding,
          turnMemoryDeps: args.turnMemoryDeps,
          turnUserMessage: args.turnUserMessage,
          ephemeralSkillIds: args.ephemeralSkillIds,
        })
        responseCount += 1
        sinks.members.setStatus(sessionId, supervisor.id, "idle")
      } catch (err) {
        sinks.members.setStatus(sessionId, supervisor.id, "errored")
        sinks.diagnostic(
          sessionId,
          toDiagnostic(err, {
            source: "agent-team",
            meta: { sessionId, extra: { memberName: supervisor.name, characterId: supervisor.id } },
          })
        )
        return
      } finally {
        this.supervisorReplies.delete(sub)
      }

      if (round >= MAX_SUPERVISOR_ROUNDS || !supervisorReplyId) break
      const parts = replies.get(supervisorReplyId)
      if (!parts) break

      const supervisorText = await this.readLastAssistantText(sessionId, supervisor.id, {
        id: supervisorReplyId,
        parts,
      })
      const dispatches = parseDispatches(supervisorText, members)
      if (dispatches.length === 0) return

      for (const d of dispatches) {
        if (this.interrupted.has(sessionId) || responseCount >= responseCap) return
        const target = members.find((m) => m.id === d.characterId)
        if (!target) continue
        // The user muted this member in the room; the supervisor's ask does
        // not outrank that.
        if (args.roomSettings.mutedMemberIds.includes(target.id)) continue
        const dispatchKey = `${d.characterId}\u0000${d.task.trim().replace(/\s+/g, " ").toLowerCase()}`
        if (seenDispatches.has(dispatchKey)) continue
        seenDispatches.add(dispatchKey)

        if (sinks.members.isStopRequested(sessionId, target.id)) {
          sinks.members.clearStopRequest(sessionId, target.id)
          continue
        }

        const dSub = subSessionId(sessionId, target.id, `${turnId}d${round}`)
        sinks.members.setStatus(sessionId, target.id, "thinking")
        try {
          const replyId = await this.runMemberSubSession({
            session,
            sessionId,
            team,
            character: target,
            members,
            memberByCharId,
            sub: dSub,
            sendContent: `Dispatch from supervisor:\n${d.task}`,
            turnTwinDeps: args.turnTwinDeps,
            turnEmbedding: args.turnEmbedding,
            turnMemoryDeps: args.turnMemoryDeps,
            turnUserMessage: args.turnUserMessage,
            ephemeralSkillIds: args.ephemeralSkillIds,
          })
          responseCount += 1
          sinks.members.setStatus(sessionId, target.id, "idle")
          if (!replyId) continue
          const reply = await this.readLastAssistantText(sessionId, target.id, { id: replyId })
          if (reply.trim()) dispatchedReplies.push({ name: target.name, reply })
        } catch (err) {
          sinks.members.setStatus(sessionId, target.id, "errored")
          sinks.diagnostic(
            sessionId,
            toDiagnostic(err, {
              source: "agent-team",
              meta: { sessionId, extra: { memberName: target.name, characterId: target.id } },
            })
          )
        }
      }
      if (dispatchedReplies.length === 0) return
    }
  }

  private async runMemberSubSession(args: RunMemberArgs): Promise<string | undefined> {
    const {
      session,
      sessionId,
      character,
      members,
      memberByCharId,
      sub,
      sendContent,
      promptAddendum,
      recordAppendix,
      messageMetadata,
      postProcessText,
      turnTwinDeps,
      turnEmbedding,
      turnMemoryDeps,
      turnUserMessage,
    } = args
    const { deps, sinks } = this

    let executionRunId: string | undefined
    let executionFailed = true
    try {
      executionRunId = await deps.execution.startMemberRun?.(sub, {
        automated: this.automatedTurns.has(sessionId),
        ...(this.automatedTurns.has(sessionId)
          ? { sourceRunIds: this.automatedTurns.get(sessionId) }
          : {}),
      })
      const history = await deps.ai.preparePersonalHistory(
        sub,
        (await deps.db.listMessages(sessionId)).map((message) => ({ ...message, sessionId })),
        { executionRunId, session }
      )
      const sharedState = await deps.ai.preparePersonalDerivedHistory(
        sub,
        [
          {
            id: `room-state:${sessionId}`,
            text: "Room shared state",
            metadata: {
              personalMarks: [
                { person: { kind: "local-person" }, source: "legacy-room-state", markedAt: 0 },
              ],
            },
          },
        ],
        { sessionId, executionRunId }
      )
      const contextSession =
        history.withheldMessageIds.length || sharedState.withheldMessageIds.length
          ? { ...session, scratchpad: undefined, workingSet: undefined }
          : session
      const referencedPaths = sinks.referencedPaths()
      const teamRecoveryPhase = deps.ai.pendingRecoveryPhase(sinks.messages.read(sessionId) ?? [])
      const baseOpts = await deps.ai.resolveSendOptions({
        session: contextSession as never,
        character,
        appSettings: sinks.settings.read(),
        ephemeralSkillIds: args.ephemeralSkillIds?.slice(),
        memberOverride: memberByCharId.get(character.id),
        referencedPaths,
        twinDeps: turnTwinDeps,
        twinUserMessage: turnUserMessage,
        precomputedQueryEmbedding: turnEmbedding,
        memoryDeps: turnMemoryDeps,
        memoryUserMessage: turnMemoryDeps ? turnUserMessage : undefined,
        twinInjectSource: "team",
        postCompaction: postCompactionFor(teamRecoveryPhase, contextSession.workingSet),
        routingSurface: "chat",
        routingContextHint: { promptText: turnUserMessage },
        executionIdentity: { runId: executionRunId },
      } as never)
      const roomSettings = resolveRoomSettings(session)
      const handoffTargets = memberByCharId.get(character.id)?.handoffTargets
      // The turn's own rows are `sendContent`: kept in the record too, every
      // member read the question, and everything referenced with it, twice.
      // Their reply line goes with the content instead. A follow-up still
      // waiting for its own turn is no part of this one (audit C09).
      const isTurnRow = turnRowMatcher(args.turnRows)
      const recordMessages = history.messages.filter(
        (message) => !isTurnRow(message) && !isUndeliveredSteer(message)
      )
      const turnReply = history.messages
        .filter(isTurnRow)
        .map((message) => readReplyTo(message))
        .find((replyTo) => replyTo !== null)
      const transcript = buildTeamTranscript({
        appendix: recordAppendix,
        messages: recordMessages as unknown as TeamTranscriptMessage[],
        respondingCharacterId: character.id,
        members: members.map((member) => ({
          id: member.id,
          name: member.name,
          role: memberByCharId.get(member.id)?.role,
        })),
        scratchpad: contextSession.scratchpad,
        handoffEnabled: (args.team.maxAutoRounds ?? 0) > 0,
        handoffTargetNames: handoffTargets
          ? handoffTargets.flatMap((id) => {
              const target = members.find((member) => member.id === id)
              return target ? [target.name] : []
            })
          : undefined,
      })
      // The system prompt keeps what the host wrote; what people and
      // participants wrote opens the member's turn as the room record.
      const finalSystemPrompt = [
        baseOpts.systemPrompt,
        promptAddendum,
        buildRoomInstructionsSection(roomSettings.instructions),
        transcript.guide,
      ]
        .filter((p) => p && p.trim())
        .join("\n\n---\n\n")
      const memberContent = withRoomRecord(
        turnReply ? prefixReplyContext(sendContent, turnReply) : sendContent,
        transcript.record
      )
      let opts: SendOptions = {
        ...baseOpts,
        ...(finalSystemPrompt ? { systemPrompt: finalSystemPrompt } : {}),
        // This host runner is entered by the desktop composer or authenticated paired UI.
        // Each member turn needs its own entry record before its first tool call.
        ...(executionRunId ? { turnId: executionRunId } : {}),
      }
      const plan = opts.routingPlan
      const settings = sinks.settings.read()
      const ctx: SubResolverCtx = {
        senderId: character.id,
        projectId: session.projectId,
        startedAt: deps.now(),
        extraMetadata: messageMetadata,
        postProcessText,
        options: opts,
        requested: { provider: opts.provider, model: opts.model },
      }
      this.subCtx.set(sub, ctx)

      let sendError: unknown
      const send = async () => {
        ctx.options = opts
        ctx.usage = undefined
        ctx.replyId = undefined
        const done = new Promise<void>((resolve, reject) => {
          this.resolvers.set(sub, { resolve, reject })
        })
        // A turn stopped while it is still going out has nobody waiting for its end.
        done.catch(() => {})
        let sent = false
        try {
          await deps.execution.runWithExecutionLease(
            {
              kind: "team",
              label: `${character.name} · ${opts.model ?? opts.provider ?? "provider"}`,
              sessionId,
              memberSessionId: sub,
              providerId: opts.provider,
              providerLimit: opts.providerConcurrencyLimit,
              exempt: true,
            },
            async () => {
              await deps.ipc.sendPrompt(sub, memberContent, opts)
              sent = true
              await done
            }
          )
        } catch (error) {
          if (sent) throw error
          // No provider was asked, so none failed.
          sendError = error
          throw new RunAndCaptureError(String(error), "send_failed")
        } finally {
          this.resolvers.delete(sub)
        }
      }
      try {
        if (plan && settings) {
          const stopped = () => this.interrupted.has(sessionId) || this.memberStops.has(sub)
          await runRoutedAttempts({
            plan,
            policy: routingAttemptPolicy({
              settings,
              plan,
              alias: opts.aliasResolution,
              session,
              character,
            }),
            sessionId,
            spanId: opts.spanId,
            record: {
              attemptKey: sub,
              surface: "agent-team",
              usageOf: () =>
                ctx.usage && turnCostAuthority(opts) === false
                  ? { ...ctx.usage, totalCostUsd: undefined }
                  : ctx.usage,
            },
            mayContinue: async () => {
              // The next attempt reuses the member's session, on a new runtime.
              await deps.ipc.closeSession(sub).catch(() => undefined)
              return !stopped()
            },
            attempt: async (candidate, attempt) => {
              if (ctx.attempt) {
                opts = await deps.ai.prepareRoutedAttempt({
                  candidate,
                  previous: opts,
                  settings,
                  surface: "team",
                  sessionId,
                  session,
                  character,
                })
                if (stopped()) throw interruption()
              }
              ctx.attempt = attempt
              attempt.signsInWith(credentialOfSend(opts))
              await send()
            },
          })
        } else {
          await send()
        }
      } catch (error) {
        throw sendError ?? error
      }
      executionFailed = false
      return ctx.replyId
    } finally {
      try {
        if (executionRunId) await deps.execution.finishMemberRun?.(executionRunId, executionFailed)
      } finally {
        this.resolvers.delete(sub)
        this.subCtx.delete(sub)
        this.streams.discard(sessionId, sub)
        this.coalescing.release(sub)
        try {
          await deps.ipc.closeSession(sub)
        } catch {
          /* sub-session may already be torn down */
        }
      }
    }
  }

  // ---- Event handler -----------------------------------------------------

  private async applyEvent(evt: ClaudeEvent): Promise<void> {
    if (this.disposed) return
    if (evt.type !== "event" && evt.type !== "session_ended" && evt.type !== "permission_request") {
      return
    }
    if (typeof evt.sessionId !== "string") return
    // An IM room member's run is the connector runtime's: it answers the
    // member's approvals in the group and writes its reply (ADR-0177).
    if (isImRoomMemberSessionId(evt.sessionId)) return
    const decoded = decodeSubSession(evt.sessionId)
    if (!decoded) return
    const { teamSessionId, characterId } = decoded
    const { deps, sinks } = this
    const isOpen = sinks.messages.isOpen(teamSessionId)

    switch (evt.type) {
      case "session_ended": {
        this.publishActivity(teamSessionId, characterId, evt.sessionId, null)
        if (!this.subCtx.has(evt.sessionId)) this.supervisorReplies.delete(evt.sessionId)
        sinks.approvals.onEnded?.(evt.sessionId)
        const r = this.resolvers.get(evt.sessionId)
        if (r) {
          if (evt.error) r.reject(sessionEndError(evt))
          else r.resolve()
        }
        return
      }
      case "permission_request": {
        // ADR-0239: an outbound call is planned before the always-allow list.
        const outbound = deps.outbound
          ? await deps.outbound.plan(evt, (decision, message, attribution) =>
              deps.ipc.approveTool(
                evt.sessionId,
                evt.requestId,
                decision,
                message,
                undefined,
                undefined,
                attribution
              )
            )
          : null
        if (outbound?.answered) return
        const personOnly = outbound?.personOnly === true
        // A per-call ask (ADR-0201, or an outbound one the plan left to a
        // person) is never answered from the always-allow list.
        if (
          !personOnly &&
          !evt.requiresPerCallApproval &&
          sinks.settings.alwaysAllowTools().includes(evt.toolName)
        ) {
          try {
            await deps.ipc.approveTool(
              evt.sessionId,
              evt.requestId,
              "allow",
              undefined,
              undefined,
              undefined,
              { authority: "policy-rule" } as never
            )
          } catch (err) {
            console.error("auto-approve failed", err)
          }
          return
        }
        if (!isOpen) {
          const deny = async (reason: string) => {
            await deps.ipc.approveTool(
              evt.sessionId,
              evt.requestId,
              "deny",
              reason,
              undefined,
              undefined,
              { authority: "system" } as never
            )
          }
          // A remote controller attached to the room decides, if one holds
          // the lease. Otherwise the waiter had nowhere to ask.
          if (sinks.approvals.routeRemote(teamSessionId, evt, deny)) return
          try {
            await deny("auto-denied: session not open")
          } catch (err) {
            console.error("non-open deny failed", err)
          }
          return
        }
        sinks.approvals.push({
          sessionId: evt.sessionId,
          requestId: evt.requestId,
          toolUseID: evt.toolUseID,
          toolName: evt.toolName,
          input: evt.input,
          title: evt.title,
          displayName: evt.displayName ? `${evt.displayName}` : evt.toolName,
          description: evt.description
            ? `From ${characterId}: ${evt.description}`
            : `From ${characterId}`,
          blockedPath: evt.blockedPath,
          decisionReason: evt.decisionReason,
          ...(outbound?.review ? { outbound: outbound.review } : {}),
          ...(personOnly || evt.requiresPerCallApproval
            ? { suppressAlwaysAllowRule: true, requiresPerCallApproval: true }
            : evt.suppressAlwaysAllowRule
              ? { suppressAlwaysAllowRule: true }
              : {}),
        })
        return
      }
      case "event": {
        const sub = evt.sessionId
        sinks.approvals.onEvent?.(sub, evt.event)
        const ctx = this.subCtx.get(sub)
        const senderId = ctx?.senderId ?? characterId

        // Seed the committed base once per turn from the store slice (open
        // pane) or Dexie, then read every member's view off the registry so
        // no member ever sees another's half-written slice.
        if (this.streams.baseOf(teamSessionId) === null) {
          // A patch written just before this turn streamed is in what it reads.
          await this.transcriptWrites.get(teamSessionId)
        }
        if (this.streams.baseOf(teamSessionId) === null) {
          this.streams.setBase(
            teamSessionId,
            isOpen
              ? (sinks.messages.read(teamSessionId) ?? (await deps.db.listMessages(teamSessionId)))
              : await deps.db.listMessages(teamSessionId)
          )
        }
        if (!ctx && !this.supervisorReplies.has(sub) && /::[^:]+r[12]$/.test(sub)) {
          const session = await deps.db.getSession(teamSessionId)
          const team = session?.teamId ? await deps.db.getTeam(session.teamId) : undefined
          const supervisor =
            !team ||
            (team.orchestration === "supervisor" && team.supervisorCharacterId === characterId)
          this.supervisorReplies.set(sub, supervisor ? new Map() : null)
        }
        const { view, baseLength } = this.streams.viewOf(teamSessionId, sub)
        const replies = this.supervisorReplies.get(sub)
        const teamMsgs = replies?.size
          ? view.map((message, index) => {
              const parts = index >= baseLength && replies.get(message.id)
              return parts ? { ...message, parts } : message
            })
          : view
        const existingIds = new Set(teamMsgs.map((m) => m.id))
        const { messages: nextMessages, result: sdkResult } = applySdkEvent(teamMsgs, evt.event)

        try {
          deps.ai.applySdkSubagentBridge(evt.event, teamSessionId)
        } catch (err) {
          console.warn("sdkSubagentBridge (room) failed", err)
        }

        const answered = sdkResult ? answeredDeployment(ctx?.options, sdkResult) : undefined
        if (sdkResult && answered) {
          if (ctx) ctx.usage = extractUsage(sdkResult, "accounting") ?? undefined
          // Only what this member wrote is its reply: before it come the others'.
          const reply = nextMessages
            .slice(baseLength)
            .findLast((message) => message.role === "assistant")
          const messageId =
            reply?.id ??
            unansweredTurnUsageId(sdkResult, ctx?.options.turnId, ctx?.attempt?.fallbacks)
          if (messageId) {
            const costAuthority = turnCostAuthority(ctx?.options)
            await deps.db
              .recordResultUsage({
                sessionId: teamSessionId,
                messageId,
                characterId: senderId,
                model: answered.modelId,
                ...(answered.providerId ? { providerId: answered.providerId } : {}),
                ...(ctx?.projectId ? { projectId: ctx.projectId } : {}),
                ...(costAuthority !== undefined ? { costAuthority } : {}),
                result: sdkResult,
              })
              .catch((err) => {
                console.warn("recordResultUsage (room) failed", err)
              })
          }
          if (!reply) return
        }

        bindPersonalMessageChanges(teamMsgs, nextMessages, ctx?.options.turnId)
        // Always let `sdkResult` proceed to seal `metadata.run`, fold streams,
        // and persist — even when `extractUsage(sdkResult)` returned null and
        // `applySdkEvent` returned `teamMsgs` by reference.
        if (nextMessages === teamMsgs && !sdkResult) return

        if (
          nextMessages.some(
            (message) => message.role === "assistant" && !existingIds.has(message.id)
          )
        ) {
          ctx?.attempt?.commit("assistant")
        }
        const pendingBranch = this.pendingBranchTags.get(teamSessionId)
        const pendingOwner = this.pendingOwners.get(teamSessionId)
        let tagged = nextMessages.map((m) => {
          if (existingIds.has(m.id)) return m
          // A row that already carries an owner keeps it — the pending owner
          // only claims rows with none yet, the same skip the 1:1
          // stamping loop makes on `branchOwnerId !== undefined`.
          const unowned =
            (m as { metadata?: { branchOwnerId?: unknown } }).metadata?.branchOwnerId === undefined
          if (m.role !== "assistant") {
            return pendingOwner && unowned ? withMetadata(m, { branchOwnerId: pendingOwner }) : m
          }
          let extra: Record<string, unknown> = {
            senderId,
            ...(ctx?.extraMetadata ?? {}),
            ...(pendingOwner && unowned ? { branchOwnerId: pendingOwner } : {}),
          }
          if (pendingBranch) {
            const ord = pendingBranch.seenByMember.get(senderId) ?? 0
            pendingBranch.seenByMember.set(senderId, ord + 1)
            const group = teamBranchGroupId(pendingBranch.anchorId, senderId, ord)
            extra = {
              ...extra,
              branchGroupId: group,
              branchIndex: pendingBranch.nextIndexByGroup.get(group) ?? 0,
            }
          }
          return withMetadata(m, extra)
        })

        if (replies || ctx?.postProcessText) {
          tagged = tagged.map((m, index) => {
            if (m.role !== "assistant" || index < baseLength) return m
            if (replies) {
              const parts = visibleSupervisorParts(m.parts)
              if (parts === m.parts) {
                replies.delete(m.id)
                return m
              }
              replies.set(m.id, m.parts)
              return { ...m, parts }
            }
            if (existingIds.has(m.id) || !ctx?.postProcessText) return m
            const newParts = m.parts.map((p) => {
              const t = (p as { type?: string }).type
              if (t !== "text") return p
              const orig = (p as { text?: string }).text ?? ""
              const next = ctx.postProcessText!(orig)
              if (next === orig) return p
              return { ...(p as object), text: next } as typeof p
            })
            return { ...m, parts: newParts }
          })
        }

        // The status string (ADR-0177): the tool this member is on,
        // read off its own slice so another member's tools never show here.
        this.publishActivity(
          teamSessionId,
          characterId,
          sub,
          deriveMemberActivity(tagged.slice(baseLength))
        )

        const coalesce = this.coalescing.get(sub)
        if (sdkResult) {
          if (!ctx) this.supervisorReplies.delete(sub)
          // Member turn boundary: drop pending coalesced work and write the
          // final list synchronously. Fold the member's recalled sources onto
          // its reply first.
          coalesce.commit.cancel()
          coalesce.persist.cancel()
          const duplicateIds = duplicateTeamResponseIds(
            tagged
              .filter((message) => message.role === "assistant")
              .map((message) => ({
                id: message.id,
                text: message.parts
                  .filter((part) => part.type === "text")
                  .map((part) => part.text)
                  .join(" "),
                existing: existingIds.has(message.id),
              }))
          )
          if (duplicateIds.size > 0) {
            tagged = tagged.filter((message) => !duplicateIds.has(message.id))
          }
          tagged = mergeTwinSourcesIntoLastAssistant(
            tagged,
            contextSourcesOf(ctx?.options.contextSources, "twin.identity")
          )
          tagged = mergeMemorySourcesIntoLastAssistant(
            tagged,
            contextSourcesOf(ctx?.options.contextSources, "memory.recall")
          )
          tagged = mergeProjectClaimSourcesIntoLastAssistant(
            tagged,
            contextSourcesOf(ctx?.options.contextSources, "memory.continuity")
          )
          tagged = mergeProjectHistorySourcesIntoLastAssistant(
            tagged,
            drainProjectHistoryEvidence(sub)
          )
          tagged = mergeRetrievalSourcesIntoLastAssistant(
            tagged,
            contextSourcesOf(ctx?.options.contextSources, "retrieval.search")
          )
          tagged = mergeWebSearchSourcesIntoLastAssistant(
            tagged,
            this.pendingWebSearch.get(teamSessionId)
          )
          tagged = attachInteractiveGrounding(tagged, ctx?.options)
          const completedAt = deps.now()
          const result = sdkResult as unknown as { duration_ms?: number; subtype?: string }
          tagged = attachRunMetadataToLastAssistant(
            tagged,
            buildCompletedRunMetadata({
              ...answeredRunMetadata(ctx?.options, answered ?? {}, {
                requestedProviderId: ctx?.requested.provider,
                requestedModelId: ctx?.requested.model,
                attempts: ctx?.attempt?.fallbacks ?? 0,
                reason: ctx?.attempt?.reason,
              }),
              startedAt: ctx?.startedAt,
              completedAt,
              reportedDurationMs: result.duration_ms,
              finishReason: result.subtype,
              routing: ctx?.options ? buildRoutingRunMetadata(ctx.options) : undefined,
            })
          )
          this.streams.fold(teamSessionId, sub, tagged)
          const persisted = this.streams.compose(teamSessionId)
          await deps.db.persistMessages(teamSessionId, persisted, { deleteIds: [...duplicateIds] })
          if (ctx) {
            ctx.replyId = tagged.slice(baseLength).findLast((m) => m.role === "assistant")?.id
          }
          if (isOpen) sinks.messages.commit(teamSessionId, persisted)
          this.coalescing.release(sub)
        } else {
          // Mid-stream: coalesce the store commit to one per frame and
          // debounce the Dexie write. The registry keeps the next event's
          // base correct.
          this.streams.applySubResult(teamSessionId, sub, tagged, baseLength)
          if (isOpen) coalesce.commit.call(tagged)
          const deleteIds = teamMsgs
            .filter((message) => !nextMessages.some((kept) => kept.id === message.id))
            .map((message) => message.id)
          if (deleteIds.length) {
            coalesce.persist.cancel()
            await deps.db.persistMessages(teamSessionId, this.streams.compose(teamSessionId), {
              deleteIds,
            })
          } else coalesce.persist.call(tagged)
        }
        if (
          !isOpen &&
          tagged.length > teamMsgs.length &&
          tagged[tagged.length - 1]?.role === "assistant"
        ) {
          await deps.db.bumpUnread(teamSessionId).catch(() => {})
        }
        return
      }
    }
  }

  /** Most recent assistant message authored by `characterId` (from Dexie, so background rooms work). */
  private async readLastAssistantText(
    roomId: string,
    characterId: string,
    reply?: { id: string; parts?: UIMessage["parts"] }
  ): Promise<string> {
    const all = await this.deps.db.listMessages(roomId)
    const history = await this.deps.ai.preparePersonalHistory(
      undefined,
      all.map((message) => ({
        ...message,
        sessionId: roomId,
        parts: reply?.id === message.id && reply.parts ? reply.parts : message.parts,
      }))
    )
    for (let i = all.length - 1; i >= 0; i--) {
      const m = all[i]
      if (m.role !== "assistant") continue
      const meta = (m as { metadata?: Record<string, unknown> }).metadata
      const senderId = typeof meta?.senderId === "string" ? meta.senderId : undefined
      if (senderId !== characterId) continue
      if (reply && m.id !== reply.id) continue
      return textFromParts(history.messages[i].parts)
    }
    return ""
  }
}

// ---- Helpers ---------------------------------------------------------------

/**
 * One-shot post-compaction recovery, the same shape `buildWorkingSetPostCompaction`
 * builds for direct chat. Inlined so the runner does not import the direct
 * chat send-options module, whose import graph reaches the renderer.
 */
function postCompactionFor(
  phaseNumber: number | null,
  workingSet: ChatSession["workingSet"]
): { phaseNumber: number; durableInstructions?: string } | undefined {
  if (phaseNumber === null) return undefined
  const durableInstructions = workingSet ? renderWorkingSetForCompaction(workingSet) : ""
  return { phaseNumber, ...(durableInstructions ? { durableInstructions } : {}) }
}

export function withMetadata(msg: UIMessage, extra: Record<string, unknown>): UIMessage {
  const prior = ((msg as { metadata?: Record<string, unknown> }).metadata ?? {}) as Record<
    string,
    unknown
  >
  return {
    ...msg,
    ...({ metadata: { ...prior, ...extra } } as { metadata: Record<string, unknown> }),
  }
}

/** Whether a room row is one of the turn's own rows (none when `rows` is unset). */
function turnRowMatcher(rows: TurnRows | undefined): (message: UIMessage) => boolean {
  if (!rows) return () => false
  const ids = new Set(rows.messageIds)
  const entries = new Set(rows.steerEntryIds)
  return (message) => {
    if (ids.has(message.id)) return true
    const entryId = entries.size > 0 ? steerMetaOf(message.metadata)?.entryId : undefined
    return entryId !== undefined && entries.has(entryId)
  }
}

/** The `targetMemberIds` stamp for a user turn addressed to picked members. */
function targetMetadata(opts: RoomSendOptions): Record<string, unknown> {
  return opts.targetMemberIds?.length ? { targetMemberIds: [...opts.targetMemberIds] } : {}
}

/** The members a stored user turn was addressed to, read defensively. */
export function targetMemberIdsOf(metadata: unknown): string[] {
  const raw = (metadata as { targetMemberIds?: unknown } | undefined)?.targetMemberIds
  return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === "string") : []
}

/** The `replyTo` stamp for a user turn that answers an earlier message. */
function replyMetadata(opts: RoomSendOptions): Record<string, unknown> {
  return opts.replyTo ? { replyTo: opts.replyTo } : {}
}

/**
 * The citations and the envelope summary for a user turn, stamped the way the
 * direct-chat send path stamps them: chip citations merged with the `@…`
 * tokens still in the typed text. A room that only honored `opts.citations`
 * recorded nothing for a hand-typed `@file`, so that message had no backlink.
 */
function referenceMetadata(
  content: SendContent,
  opts: RoomSendOptions
): { mentions?: ContextRef[]; promptPreamble?: PromptPreambleSummary } {
  const mentions = resolveTurnContextRefs(
    content,
    chatMentionResolvers(),
    opts.citations ?? [],
    opts.attachmentManifest?.length ?? 0
  )
  return {
    ...(mentions.length > 0 ? { mentions } : {}),
    ...(opts.promptPreamble ? { promptPreamble: opts.promptPreamble } : {}),
  }
}

/** The `collaboration.author` stamp for a user turn written by another principal. */
function authorMetadata(opts: RoomSendOptions): Record<string, unknown> {
  if (!opts.author) return {}
  return {
    collaboration: {
      author: {
        kind: opts.author.kind,
        id: opts.author.id,
        ...(opts.author.displayName ? { displayName: opts.author.displayName } : {}),
        ...(opts.author.source ? { source: opts.author.source } : {}),
      },
    },
  }
}
