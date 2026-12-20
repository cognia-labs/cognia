"use client"

/**
 * Zustand chat state store (`useChatStore`) and session-scoped selector hooks.
 *
 * Tracks per-session messages, streaming status, concurrent stream limits,
 * pending tool approvals, steering queues, command overrides, and composer
 * references.
 */
import type { UIMessage } from "ai"
import type { AttachmentManifestEntry } from "@/lib/chat/attachments/dispatch"
import { create } from "zustand"
import type {
  MessageReplyTo,
  PendingApproval,
  SendContent,
  SendContentBlock,
  SendOptions,
} from "@cognia/agent-config-types"
import type { CogniaDiagnostic } from "@cognia/diagnostics"
import type { ContextSelectionRef } from "@cognia/plugin-contract/types/artifact/artifact"
import { contextSelectionIdentity } from "@/lib/chat/mentions/selection-identity"
import type { ContextRef } from "@/lib/chat/mentions/types"
import type { CarriedPromptPreamble, PromptPreambleSummary } from "@/lib/chat/prompt-preamble"
import type { FollowUpIntent, SteerFallbackReason } from "@/lib/chat/steer"
import { turnAdmissionMetaOf } from "@/lib/chat/turn-admission"
import { nextNavEpoch } from "@/lib/ui/nav-epoch"
import { resetNewChatDraft } from "@/stores/chat/new-chat-draft-store"
import { chatSwitchPerformance } from "@/lib/perf/chat-switch-performance"
import { visibleThread } from "@/lib/chat/branch-visibility"
import {
  beginComputerUsePipRun,
  clearComputerUsePipSession,
  setComputerUsePipRunEnded,
} from "@/lib/automation/computer-use-pip"
import { resolveRootSessionId } from "@/lib/ai/agent/team/root-session"
import { useApprovalJournalStore, toPersistedApproval } from "@/stores/agent/approval-journal-store"
import {
  IDLE_TIMING,
  hasNewAssistantOutput,
  nextRunTiming,
  type RunTiming,
} from "@/lib/chat/run-status"
import { nextToolTimestamps } from "@/lib/chat/run-record"
import { useMemo, useSyncExternalStore } from "react"
import {
  chatTurnOutcomeOf,
  isRecoverableChatFailure,
  lastUserMessage,
  mergeChatTurnMetadata,
  type ChatTurnOutcomeState,
} from "@/lib/chat/continuation"
import { getExecutionBroker, DEFAULT_AI_TURN_LIMIT } from "@/lib/execution/broker"
import {
  insertSteerEntry,
  isDerivedEntry,
  type DerivedSteerSource,
} from "@/lib/execution/steer-queue"
import type { ExecutionOrigin } from "@/types/execution/origin"
import type { AutomatedTurnProducer } from "@cognia/agent-config-types/automated-turn"
import type { ChatStatus, PermissionMode } from "@cognia/plugin-contract/stores/chat/chat-store"
export type { ChatStatus, PermissionMode } from "@cognia/plugin-contract/stores/chat/chat-store"

/** Optional facts about a status change the store cannot know on its own. */
export interface SessionStatusOptions {
  /** Epoch ms the turn actually started (see `setSessionStatus`). */
  startedAt?: number
  turnOutcome?: ChatTurnOutcomeState
  retryable?: boolean
  turnMessageId?: string
}

/**
 * A queued steer message — a follow-up the user sent while the turn was still
 * running. Holds the framing `text` (for display + replay) plus the original
 * non-text content blocks (`blocks`, e.g. pasted/attached images) so a queued
 * steer keeps its attachments when it is finally replayed. `id` is a stable key
 * for per-entry edit/remove in the Run Panel.
 */
export type SteerEntry = {
  id: string
  text: string
  /** Monotonic `chatTurnPerformance.now()` captured when queued so replay retains wait time (audit UI25). */
  queuedAtPerfMs?: number
  blocks?: SendContentBlock[]
  /** Provenance aligned with leading attachment blocks, with source Blobs already persisted. */
  attachmentManifest?: readonly AttachmentManifestEntry[]
  /** Pre-search sources attached to this follow-up; replayed with the drained turn. */
  webSearchContext?: SendOptions["webSearchContext"]
  /** The message this follow-up answers, replayed with the drained turn. */
  replyTo?: MessageReplyTo
  /**
   * A team room's members the person picked for this follow-up (ADR-0177
   * batch 3), replayed with the drained turn. Without it a queued message to
   * one member of a `mention_only` or manual room reached nobody.
   */
  targetMemberIds?: readonly string[]
  /**
   * The records this follow-up cited when it was typed (ADR-0157). The
   * optimistic bubble already carries them as `metadata.mentions`; the queue
   * copy is what a REMOTE replay — a companion's `room_send` drain — forwards
   * to the host, whose persisted row is the one the backlinks index.
   */
  citations?: ContextRef[]
  /** What the follow-up's context envelope carried; merged on drain. */
  promptPreamble?: PromptPreambleSummary
  /**
   * Who it came from (ADR-0252 §5). Absent on a person's follow-up. A derived
   * entry (an automation, a wakeup, a review) always waits behind people and
   * drains in its own boundary as one brief (`lib/execution/steer-queue.ts`).
   */
  origin?: ExecutionOrigin
  /** Derived only: which kind of update, the label of its line in the brief. */
  derivedSource?: DerivedSteerSource
  /** Derived only: a newer entry with the same key replaces the older one. */
  dedupeKey?: string
  /** Derived only: the producer the drained brief is stamped with (ADR-0239). */
  automatedTurn?: AutomatedTurnProducer
  /**
   * A person's only: what they asked for. `queue` replays as a plain next
   * message; `steer` (or absent) is a correction that could not join the turn
   * it was written for and keeps the steer framing. Either way each person's
   * entry is a turn of its own.
   */
  intent?: FollowUpIntent
  /** Why a `steer` entry could not join the running turn (shown on its bubble). */
  fallback?: SteerFallbackReason
}

/**
 * Snapshot of a session's most recent send. The renderer holds this so that
 * `lib/claude/routing-fallback.ts` can re-issue the turn against the next
 * entry in `options.aliasResolution.fallbackEntries` when the SDK reports a
 * transient error. Transient — never persisted to Dexie.
 *
 * `attemptIndex` is the index into `fallbackEntries` for the swap that
 * produced the current `options.provider`/`model` pair: 0 on the original
 * send (alias resolved to its primary), N for retry against `fallbackEntries[N]`.
 * Capping retries at `fallbackEntries.length` keeps us bounded.
 */
export interface LastSendCacheEntry {
  /** Wall clock at this provider dispatch, for measured failure latency. */
  startedAt?: number
  content: SendContent
  options: SendOptions
  attemptIndex: number
  /**
   * Cursor into each error-class-specific fallback chain
   * (`aliasResolution.specialFallbacks`) — independent of `attemptIndex`,
   * which tracks the MAIN chain. Absent until a special-class failure
   * routes through its dedicated chain.
   */
  specialAttempts?: Partial<Record<"contextWindowExceeded" | "contentPolicy", number>>
  /** Transient retries consumed per class, independent of the candidate cursor. */
  retriesByClass?: Partial<
    Record<import("@cognia/provider-types/error-class").ProviderErrorClass, number>
  >
  /** First visible assistant output or tool dispatch has made replay unsafe. */
  routingCommitted?: boolean
  /**
   * Router + Fusion (ADR-0188): reroutes this ledgered turn has taken, capped
   * at `MAX_LEDGERED_REROUTES`. Absent on every other turn.
   */
  routerFusionReroutes?: number
  /**
   * Who answers a turn addressed with a leading `@handle`
   * (`lib/chat/turn-route/`). The builtin lane seals its reply from the event
   * stream, long after the send path returned, so the stamp waits here and the
   * seal copies it onto the reply's run metadata. Absent on unaddressed turns.
   */
  routeStamp?: import("@/lib/chat/message-run-metadata").MessageRunRouteStamp
  /** Original requested provider/model before any fallback retry, for reply attribution. */
  requestedProviderId?: string
  requestedModelId?: string
  /** Error class or reason that triggered the most recent fallback switch. */
  fallbackReason?: string
}

/**
 * A workflow graph element staged as a reference chip for the next copilot
 * turn. Denormalized (label + kind stored) so the chip renders without the
 * live editor store, and expanded to `@node:<id>` / `@edge:<id>` at send time.
 */
export interface WorkflowElementRef {
  type: "node" | "edge"
  id: string
  label: string
  kind: string
}

export interface FileReference {
  /** Absolute path on disk; what the SDK needs in `additionalDirectories`. */
  absolute: string
  /** Path relative to the workspace root, with forward slashes. */
  relative: string
  isDir: boolean
}

/**
 * Records that the in-flight turn for a session is an edit request aimed at a
 * specific artifact (set when an artifact-selection chip is sent). Consumed at
 * turn-complete to route the AI revision into a pending review proposal instead
 * of auto-creating a new artifact. See `lib/artifacts/route-ai-revision.ts`.
 */
export interface ArtifactEditTarget {
  artifactId: string
  requestId: string
}

/**
 * Per-command frontmatter overrides applied to the *next* send and then
 * cleared. Set by the composer when the user picks a custom slash command
 * whose `.claude/commands/<name>.md` declares a `model:`, `paths:`, or
 * `allowed-tools:` frontmatter field.
 */
export interface PendingCommandOverrides {
  model?: string
  allowedTools?: string[]
  paths?: string[]
}

/**
 * Per-session transient chat state. One of these exists for every *open*
 * session (tab / pane). The active session's slice is additionally mirrored
 * onto the store's top-level `messages` / `status` / `errorMessage` /
 * `pendingApprovals` / … fields so the ~130 call sites that read "the focused
 * conversation" keep working unchanged, while background panes read their own
 * slice via the `useSession*` selector hooks below.
 *
 * Concurrency note (ADR — concurrent chat sessions): events for a non-focused
 * but open session must keep updating *its* slice (so its pane keeps streaming
 * live); switching focus must never wipe a background slice. The store is the
 * single source of truth for that isolation — `use-agent-chat` routes every
 * SDK event to the slice for `evt.sessionId`.
 */
export interface SessionChatSlice {
  /** Anchor of the live turn, independent of later queued user messages. */
  activeTurnMessageId?: string | null
  /** Transient, turn-owned native prediction; never part of the transcript. */
  promptPrediction?: {
    turnId: string
    requestedAt: number
    userMessageId: string | null
    text: string | null
    contextKey?: string
    branchKey?: string
  }
  messages: UIMessage[]
  status: ChatStatus
  /**
   * Raw technical failure text. Kept as the log/report artifact and as the
   * legacy channel; `errorDiagnostic` is the one carrying structure.
   */
  errorMessage: string | null
  /**
   * The structured failure, when the producer emitted one.
   *
   * Added alongside `errorMessage` rather than replacing it: the string field
   * is read by ~10 sites plus an e2e spec, and widening it would have meant a
   * breaking rewrite for no benefit the parallel field doesn't give. Producers
   * migrate one at a time; `setSessionDiagnostic` keeps both in lock-step.
   */
  errorDiagnostic: CogniaDiagnostic | null
  pendingApprovals: PendingApproval[]
  /** Per-session assistant-branch selection (see `selectVisibleMessages`). */
  activeBranchByGroup: Record<string, string>
  messagesLoading: boolean
  messagesLoadError: string | null
  messagesReloadNonce: number
  /**
   * Steer queue — follow-up messages the user typed while this session's turn
   * was still running, held client-side until they can be delivered.
   *
   * This is the FALLBACK lane, not the only one: the Anthropic sidecar accepts
   * a message straight into the running query's streaming input, and a message
   * that lands that way never reaches this queue at all. Entries pile up here
   * when there is no live lane (any non-Anthropic provider, or a team turn) or
   * when the running query already closed its input, and are replayed as one
   * fresh framed turn once the turn settles. See `lib/chat/steer.ts` and
   * `lib/chat/steer-runtime.ts`.
   *
   * Each entry's `id` is mirrored on its transcript message as
   * `metadata.steer.entryId`, which is what carries the delivery state the
   * bubble renders. The run panel shows only the pending count.
   */
  steerQueue: SteerEntry[]
  /**
   * The user message whose turn is WAITING for admission — the execution slot
   * for its working tree is held (a plan step, another conversation) or the
   * shared ceiling is full — or null when nothing is waiting.
   *
   * The message itself carries `metadata.turnAdmission` (what it waits for),
   * persisted so the row survives a reload. This field is the live half: a row
   * marked queued whose id is not here is a wait the app no longer holds (the
   * window reloaded mid-wait), and renders as not sent instead of as waiting
   * forever. Slice-only (not projected). See `lib/chat/turn-admission.ts`.
   */
  queuedTurnMessageId: string | null
  /** Active-work clock for the run-status bar's elapsed timer. */
  runTiming: RunTiming
  /**
   * Monotonic per-session run counter. Bumped on each fresh idle/error→streaming
   * edge (NOT on an approval resume), and used as the join key for the persisted
   * `RunRecord`. Starts at 0; the first turn is run 1.
   */
  runId: number
  /**
   * When the current error began: stamped on the edge into `error`, kept while
   * the session stays there, cleared on leaving it. The live band (ADR-0270 §4)
   * compares it with the person's "Mark handled" time, so a run that fails
   * after the mark lifts the conversation again. Slice-only (not projected).
   */
  errorAt: number | null
  /**
   * Transient per-tool timing keyed by `toolCallId` — `startedAt` on first
   * sighting, `endedAt` on terminal state. Drives the Run Panel's per-tool
   * elapsed. Slice-only (not projected); cleared when a fresh turn starts.
   */
  toolTimestamps: Record<string, { startedAt: number; endedAt?: number }>
  /**
   * Status to restore once the last live approval in this slice settles.
   * Defaults to `"streaming"` for sidecar turns, while idle-chat voice tool
   * approvals pass `"idle"` so settling does not strand an idle chat in
   * `"streaming"` (AV08). Slice-only (not projected).
   */
  approvalReturnStatus: ChatStatus | null

  // --- Composer draft context -----------------------------------------------
  // These used to be single top-level fields, wiped on every focus change by a
  // `uiReset` that described them as belonging to "the pane you're typing in".
  // With two panes there are two of those, and one conversation's @-mentions,
  // staged context and permission mode landed in the other's composer. Even
  // single-pane, switching away and back threw the draft's context away.
  //
  // They live in the slice for the same reason `messages` does, and project
  // onto the store top level so existing readers are unchanged.

  /** `null` means "fall back to character / app default". */
  permissionMode: PermissionMode | null
  referencedPaths: FileReference[]
  referencedWorkflowElements: WorkflowElementRef[]
  /**
   * Citations from picks that leave NO token in the message text — a remote
   * document staged as an attachment, a memory / issue / plan / conversation /
   * artifact staged as a context chip. Merged with the tokens
   * `resolve-mentions.ts` parses out of the sent text and stored together as
   * `metadata.mentions`, then cleared with the rest of the composer's staged
   * material once the send commits.
   *
   * Was `referencedDocs` while it sat unread: nothing called `addCitedRef`, so
   * the `doc` ContextRef its own type docs called "the ONLY record that the
   * turn cited that document" was never written. The name went with the wiring
   * — the list is not document-specific and never was (its type is
   * `ContextRef[]`), and a name that says otherwise mis-sends the next reader.
   */
  citedRefs: ContextRef[]
  contextSelections: ContextSelectionRef[]
  /**
   * Context envelopes carried over from a message put back into the composer
   * (`lib/chat/composer-restore.ts`): the referenced material and web results
   * it was sent with, re-applied verbatim on the next send and cleared by it.
   */
  carriedPreambles: CarriedPromptPreamble[]
  pendingCommandOverrides: PendingCommandOverrides | null
  bookmarkedIds: string[]
  webSearchOnForNextSend: boolean
  ephemeralSkillIds: string[]
  /**
   * The message the next send answers (ADR-0177). Set by a row's
   * reply action, shown as a chip over the composer, stamped as
   * `metadata.replyTo` on the user turn, and cleared once that turn commits.
   */
  replyTo: MessageReplyTo | null
}

/** Default-initialised slice. `loading` seeds the hydration spinner for a
 * freshly-focused (not-yet-hydrated) session. */
export function makeSessionSlice(loading = false): SessionChatSlice {
  return {
    messages: [],
    status: "idle",
    errorMessage: null,
    errorDiagnostic: null,
    pendingApprovals: [],
    activeBranchByGroup: {},
    messagesLoading: loading,
    messagesLoadError: null,
    messagesReloadNonce: 0,
    steerQueue: [],
    queuedTurnMessageId: null,
    runTiming: IDLE_TIMING,
    runId: 0,
    errorAt: null,
    toolTimestamps: {},
    approvalReturnStatus: null,
    permissionMode: null,
    referencedPaths: [],
    referencedWorkflowElements: [],
    citedRefs: [],
    contextSelections: [],
    carriedPreambles: [],
    pendingCommandOverrides: null,
    bookmarkedIds: [],
    webSearchOnForNextSend: false,
    ephemeralSkillIds: [],
    replyTo: null,
  }
}

/**
 * Renderer-facing display of the concurrent-stream ceiling. The AUTHORITATIVE
 * cap now lives in the unified {@link getExecutionBroker} (`ai-turn` limit),
 * which also counts headless legs — see `selectIsAtStreamCap` /
 * `useIsAtStreamCap` below. Re-exported from the broker default so any consumer
 * referencing the constant reflects the unified ceiling.
 */
export const MAX_CONCURRENT_STREAMS = DEFAULT_AI_TURN_LIMIT

/** Top-level fields the active session's slice is mirrored onto. */
type ProjectedField =
  | "messages"
  | "status"
  | "errorMessage"
  // Must stay in lock-step with `errorMessage` across all three of the slice
  // type, `projectSlice` and `sliceForId` — a gap in any one of them loses the
  // diagnostic when the user switches the focused session.
  | "errorDiagnostic"
  | "pendingApprovals"
  | "activeBranchByGroup"
  | "messagesLoading"
  | "messagesLoadError"
  | "messagesReloadNonce"
  | "permissionMode"
  | "referencedPaths"
  | "referencedWorkflowElements"
  | "citedRefs"
  | "contextSelections"
  | "carriedPreambles"
  | "pendingCommandOverrides"
  | "bookmarkedIds"
  | "webSearchOnForNextSend"
  | "ephemeralSkillIds"
  | "replyTo"

/** Project a slice onto the store's top-level (active-session) fields. */
function projectSlice(slice: SessionChatSlice): Pick<ChatState, ProjectedField> {
  return {
    messages: slice.messages,
    status: slice.status,
    errorMessage: slice.errorMessage,
    errorDiagnostic: slice.errorDiagnostic,
    pendingApprovals: slice.pendingApprovals,
    activeBranchByGroup: slice.activeBranchByGroup,
    messagesLoading: slice.messagesLoading,
    messagesLoadError: slice.messagesLoadError,
    messagesReloadNonce: slice.messagesReloadNonce,
    permissionMode: slice.permissionMode,
    referencedPaths: slice.referencedPaths,
    referencedWorkflowElements: slice.referencedWorkflowElements,
    citedRefs: slice.citedRefs,
    contextSelections: slice.contextSelections,
    carriedPreambles: slice.carriedPreambles,
    pendingCommandOverrides: slice.pendingCommandOverrides,
    bookmarkedIds: slice.bookmarkedIds,
    webSearchOnForNextSend: slice.webSearchOnForNextSend,
    ephemeralSkillIds: slice.ephemeralSkillIds,
    replyTo: slice.replyTo,
  }
}

const EMPTY_PROJECTION = projectSlice(makeSessionSlice())

/** Read the slice for `id`, seeding from the active projection when the id is
 * the active session but its slice has not been materialised yet. */
/**
 * Resolve the UI bucket a permission ask belongs to. An ask arrives on the
 * session that produced it: a team sub-session id (`…::char::…`), a dispatched
 * subagent's ephemeral id, or a plain chat session. Team + subagent asks
 * re-bucket under the session the user is looking at (parent team / parent
 * chat); everything else buckets under its own id.
 */
/** Write-through to the durable approval journal — best-effort, never throws. */
function writeApprovalJournal(
  fn: (journal: ReturnType<typeof useApprovalJournalStore.getState>) => void
): void {
  try {
    fn(useApprovalJournalStore.getState())
  } catch {
    // The durable mirror is best-effort; the in-memory store is authoritative.
  }
}

/**
 * The session whose history contains `messageId`, plus that history. Checks the
 * active projection first — the focused session's slice is materialised lazily,
 * so `sessions[activeSessionId]` can still be missing while `messages` is live.
 * Returns null when no open session holds the id.
 */
function findMessageOwner(
  s: ChatState,
  messageId: string
): { sessionId: string; messages: UIMessage[] } | null {
  if (s.activeSessionId != null && s.messages.some((m) => m.id === messageId)) {
    return { sessionId: s.activeSessionId, messages: s.messages }
  }
  for (const [sessionId, slice] of Object.entries(s.sessions)) {
    if (slice.messages.some((m) => m.id === messageId)) {
      return { sessionId, messages: slice.messages }
    }
  }
  return null
}

function isBookmarked(m: UIMessage): boolean {
  return (m as { metadata?: { bookmarked?: unknown } }).metadata?.bookmarked === true
}

/**
 * Starred message ids across `msgs` plus every other open session's history.
 *
 * `bookmarkedIds` is one flat set but `messages` is per-slice, and the star is
 * rendered for whichever pane a message is in — so deriving from the freshly
 * loaded history alone would drop a split pane's bookmarks and blank its stars
 * on every active-session load. `otherSessions` is scanned to keep them.
 *
 * Only called from the history-load path, never from the streaming one: it
 * mints a new array, and the timeline subscribes to `bookmarkedIds` by
 * identity.
 */
export function deriveBookmarkedIds(
  msgs: UIMessage[],
  otherSessions: Record<string, SessionChatSlice> = {},
  excludeSessionId?: string | null
): string[] {
  const out = new Set<string>()
  for (const m of msgs) if (isBookmarked(m)) out.add(m.id)
  for (const [id, slice] of Object.entries(otherSessions)) {
    if (id === excludeSessionId) continue
    for (const m of slice.messages) if (isBookmarked(m)) out.add(m.id)
  }
  return [...out]
}

/**
 * Write-through of a bookmark flag to Dexie — best-effort, never throws.
 * Dynamically imported so the store keeps no static dependency on the db layer
 * (the same shape `lib/remote-control/query-answerer` uses).
 */
function writeBookmark(sessionId: string, messageId: string, bookmarked: boolean): void {
  void import("@/lib/db/messages")
    .then(({ updateMessageMetadata }) =>
      updateMessageMetadata(sessionId, messageId, { bookmarked })
    )
    .catch(() => {
      // Durable mirror is best-effort; the in-memory store is authoritative.
    })
}

/**
 * The session an approval surfaces in: the root of a team sub-session or a
 * (possibly nested) subagent session, so a grandchild's ask is not stranded
 * on its parent's ephemeral session.
 */
function resolveApprovalBucket(sessionId: string): string {
  return resolveRootSessionId(sessionId)
}

/**
 * Locate the session slice holding `requestId`, checking the routed bucket
 * first and falling back to a scan across open slices when the route has
 * already been cleared. Shared by `clearApproval` and `markApprovalInterrupted`.
 */
function findApprovalBucket(
  s: ChatState,
  requestId: string,
  sessionId?: string
): string | null | undefined {
  const routed = sessionId ? resolveApprovalBucket(sessionId) : undefined
  if (routed && sliceForId(s, routed).pendingApprovals.some((a) => a.requestId === requestId)) {
    return routed
  }
  const scanned = Object.keys(s.sessions).find((k) =>
    s.sessions[k].pendingApprovals.some((a) => a.requestId === requestId)
  )
  if (scanned) return scanned
  if (s.pendingApprovals.some((a) => a.requestId === requestId)) return s.activeSessionId
  return routed
}

/** Max idle, non-mounted session slices retained in memory before oldest-visited eviction. */
const MAX_IDLE_SESSION_SLICES = 40

function hasComposerDraft(slice: SessionChatSlice): boolean {
  return (
    slice.referencedPaths.length > 0 ||
    slice.referencedWorkflowElements.length > 0 ||
    slice.citedRefs.length > 0 ||
    slice.contextSelections.length > 0 ||
    slice.carriedPreambles.length > 0 ||
    slice.pendingCommandOverrides !== null ||
    slice.ephemeralSkillIds.length > 0 ||
    slice.replyTo !== null ||
    slice.steerQueue.length > 0
  )
}

/** Monotonic recency counter for true LRU idle-slice eviction (never breaks tab order). */
let sessionVisitSeq = 0
const sessionLastVisited = new Map<string, number>()

/**
 * Drop the in-memory slices of the least recently visited idle sessions once
 * more than {@link MAX_IDLE_SESSION_SLICES} are materialised. Memory only: an
 * evicted session stays in `openSessionIds`, so it keeps every "open" meaning
 * (approval routing, live host-state channels, auto-archive exemption) and the
 * pane's history hydration rebuilds its slice the next time it is focused.
 * Closing a session stays an explicit `closeSession`, with its cleanup.
 */
function pruneIdleSessionSlices(
  sessions: Record<string, SessionChatSlice>,
  openSessionIds: string[],
  keep: {
    activeId: string
    splitSessionId: string | null
    paneIdsBySession: Record<string, string[]>
    backgroundHolds: Record<string, string[]>
  }
): Record<string, SessionChatSlice> {
  sessionVisitSeq += 1
  sessionLastVisited.set(keep.activeId, sessionVisitSeq)
  const evictable: string[] = []
  for (const id of openSessionIds) {
    if (
      id === keep.activeId ||
      id === keep.splitSessionId ||
      Boolean(keep.paneIdsBySession[id]?.length) ||
      Boolean(keep.backgroundHolds[id]?.length)
    ) {
      continue
    }
    const slice = sessions[id]
    // Only a materialised slice costs memory; an already-evicted id is not counted.
    if (
      slice &&
      slice.status === "idle" &&
      !slice.messagesLoading &&
      slice.pendingApprovals.length === 0 &&
      !hasComposerDraft(slice)
    ) {
      evictable.push(id)
    }
  }
  const overflow = evictable.length - MAX_IDLE_SESSION_SLICES
  if (overflow <= 0) return sessions
  evictable.sort((a, b) => (sessionLastVisited.get(a) ?? 0) - (sessionLastVisited.get(b) ?? 0))
  const nextSessions = { ...sessions }
  for (const id of evictable.slice(0, overflow)) {
    delete nextSessions[id]
    sessionLastVisited.delete(id)
  }
  return nextSessions
}

function sliceForId(state: ChatState, id: string): SessionChatSlice {
  const existing = state.sessions[id]
  if (existing) return existing
  if (id === state.activeSessionId) {
    return {
      messages: state.messages,
      status: state.status,
      errorMessage: state.errorMessage,
      errorDiagnostic: state.errorDiagnostic,
      pendingApprovals: state.pendingApprovals,
      activeBranchByGroup: state.activeBranchByGroup,
      messagesLoading: state.messagesLoading,
      messagesLoadError: state.messagesLoadError,
      messagesReloadNonce: state.messagesReloadNonce,
      permissionMode: state.permissionMode,
      referencedPaths: state.referencedPaths,
      referencedWorkflowElements: state.referencedWorkflowElements,
      citedRefs: state.citedRefs,
      contextSelections: state.contextSelections,
      carriedPreambles: state.carriedPreambles,
      pendingCommandOverrides: state.pendingCommandOverrides,
      bookmarkedIds: state.bookmarkedIds,
      webSearchOnForNextSend: state.webSearchOnForNextSend,
      ephemeralSkillIds: state.ephemeralSkillIds,
      replyTo: state.replyTo,
      // steerQueue / runTiming / runId / toolTimestamps are slice-only (not
      // projected onto the top-level active mirror), so seed them from defaults
      // when materialising a slice for the active session before its first write.
      steerQueue: [],
      queuedTurnMessageId: null,
      runTiming: IDLE_TIMING,
      runId: 0,
      errorAt: null,
      toolTimestamps: {},
      approvalReturnStatus: null,
    }
  }
  return makeSessionSlice()
}

/**
 * Stamp `runTiming.firstTokenAt` once when the first visible assistant output
 * (text, reasoning, or tool call) arrives on a locally initiated streaming turn.
 * Skipped on reattached turns so TTFT is never fabricated from a back-dated start.
 */
function maybeStampFirstToken(
  slice: SessionChatSlice,
  messages: readonly UIMessage[]
): Partial<SessionChatSlice> | undefined {
  if (
    slice.status !== "streaming" ||
    slice.runTiming.startedAt == null ||
    slice.runTiming.firstTokenAt != null ||
    slice.runTiming.reattached
  ) {
    return undefined
  }
  if (!hasNewAssistantOutput(slice.messages, messages)) return undefined
  return { runTiming: { ...slice.runTiming, firstTokenAt: Date.now() } }
}

/**
 * Status-change patch that also advances the run clock. Every status mutation
 * (setStatus / setSessionStatus / setError / pushApproval / clearApproval)
 * routes through this so the elapsed timer starts, pauses on approval, and
 * clears on settle in one place.
 */
function statusPatch(
  state: ChatState,
  id: string,
  next: ChatStatus,
  opts?: SessionStatusOptions
): Partial<SessionChatSlice> {
  const prev = sliceForId(state, id)
  const now = Date.now()
  // Only a fresh clock can be back-dated; a running or paused one already
  // carries the turn's real start.
  const freshClock = prev.runTiming?.startedAt == null
  const backdated =
    freshClock &&
    typeof opts?.startedAt === "number" &&
    Number.isFinite(opts.startedAt) &&
    opts.startedAt < now - 500
  const startedAt =
    freshClock && typeof opts?.startedAt === "number" && Number.isFinite(opts.startedAt)
      ? Math.min(opts.startedAt, now)
      : now
  const nextTiming = nextRunTiming(prev.runTiming, next, startedAt)
  const patch: Partial<SessionChatSlice> = {
    status: next,
    runTiming:
      backdated && nextTiming.startedAt != null ? { ...nextTiming, reattached: true } : nextTiming,
  }
  // The error's start, for the live band's "Mark handled" (ADR-0270 §4).
  if (next === "error") patch.errorAt = prev.status === "error" ? (prev.errorAt ?? now) : now
  else if (prev.errorAt != null) patch.errorAt = null
  // `nextRunTiming` stamps a fresh pause with the same instant; a back-dated
  // turn that is paused on approval started its pause now, not at its start.
  if (next === "awaiting_approval" && freshClock && patch.runTiming?.pausedAt != null) {
    patch.runTiming = { ...patch.runTiming, pausedAt: now }
  }
  // Fresh-turn edge: idle/error → streaming (a non-null prior startedAt means a
  // resume from an approval pause, which must NOT mint a new run). Bump the run
  // counter and reset the per-tool timing for the new turn.
  if (next === "streaming" && prev.runTiming.startedAt == null) {
    patch.runId = prev.runId + 1
    patch.toolTimestamps = {}
    beginComputerUsePipRun(id, patch.runId)
  }
  // A live stream supersedes any recorded failure: a banner left over from a
  // dropped/errored attempt must not ride a session that is streaming again.
  // New sends clear the error explicitly; this backstop covers status-only
  // recoveries (reconnect resumes, queue retries) that skip the send path.
  if (next === "streaming" && (prev.errorMessage != null || prev.errorDiagnostic != null)) {
    patch.errorMessage = null
    patch.errorDiagnostic = null
  }
  const wasBusy = prev.status === "streaming" || prev.status === "awaiting_approval"
  if (wasBusy && next !== "streaming" && next !== "awaiting_approval") setComputerUsePipRunEnded(id)
  const latestUser = lastUserMessage(selectVisibleMessages(prev.messages, prev.activeBranchByGroup))
  const anchorId = opts?.turnMessageId ?? prev.activeTurnMessageId
  const lastUser =
    (anchorId
      ? prev.messages.find((message) => message.role === "user" && message.id === anchorId)
      : undefined) ?? latestUser
  const previousOutcome = chatTurnOutcomeOf(lastUser?.metadata)
  const turnCanFail =
    wasBusy ||
    previousOutcome?.state === "running" ||
    previousOutcome?.state === "failed" ||
    (!previousOutcome && prev.messages.at(-1)?.id === lastUser?.id)
  // A Host can lose contact after streaming a partial answer. Idle only
  // releases this client. Preserve the admission evidence and never infer
  // a completed reply or invite a blind retry from that transition.
  const admission = next === "idle" && wasBusy ? turnAdmissionMetaOf(lastUser?.metadata) : null
  const outcome =
    opts?.turnOutcome ??
    (next === "streaming" && !wasBusy
      ? "running"
      : next === "error" && turnCanFail
        ? "failed"
        : next === "idle" && wasBusy
          ? admission?.state === "outcome_unknown" || admission?.state === "failed"
            ? "failed"
            : "completed"
          : undefined)
  const user = outcome ? lastUser : undefined
  if (user && outcome) {
    patch.activeTurnMessageId = outcome === "running" ? user.id : null
    const stamp = {
      state: outcome,
      revision: (chatTurnOutcomeOf(user.metadata)?.revision ?? 0) + 1,
      retryable:
        outcome === "interrupted" ||
        outcome === "running" ||
        (admission?.state !== "outcome_unknown" &&
          (opts?.retryable ?? isRecoverableChatFailure(prev.errorDiagnostic, prev.errorMessage))),
    }
    patch.messages = prev.messages.map((message) =>
      message.id === user.id
        ? {
            ...message,
            metadata: { ...(message.metadata as Record<string, unknown>), chatTurnOutcome: stamp },
          }
        : message
    )
    // Targeted, queued metadata writes survive terminal transcript snapshots
    // and are published through the existing Host transcript revision stream.
    void import("@/lib/db/messages")
      .then(({ updateMessageMetadata }) => {
        const current = useChatStore
          .getState()
          .sessions[id]?.messages.find((message) => message.id === user.id)
        if (chatTurnOutcomeOf(current?.metadata)?.revision !== stamp.revision) return
        return updateMessageMetadata(id, user.id, { chatTurnOutcome: stamp })
      })
      .catch(() => undefined)
  }
  return patch
}

/** Write `patch` into session `id`'s slice; re-project onto the top-level
 * fields when `id` is the active session so backward-compat readers stay in
 * sync. Returns the partial state for `set(...)`. */
function patchSliceState(
  state: ChatState,
  id: string,
  patch: Partial<SessionChatSlice>
): Partial<ChatState> {
  const nextSlice = { ...sliceForId(state, id), ...patch }
  const sessions = { ...state.sessions, [id]: nextSlice }
  if (id === state.activeSessionId) {
    return { sessions, ...projectSlice(nextSlice) }
  }
  return { sessions }
}

/**
 * Write `patch` into a NAMED session's slice, or the active one when the
 * caller does not name it. `null` is not "no session" — it is "whoever has
 * focus", which is the historical behaviour every un-migrated caller relies on.
 */
function patchComposerState(
  state: ChatState,
  sessionId: string | null | undefined,
  patch: Partial<SessionChatSlice>
): Partial<ChatState> {
  return sessionId == null
    ? patchActiveState(state, patch)
    : patchSliceState(state, sessionId, patch)
}

/**
 * The slice a composer write reads from — the named session, else the active
 * one, else the bare projection (the pre-session ephemeral case, where the
 * top-level fields ARE the state).
 */
function composerSlice(state: ChatState, sessionId: string | null | undefined): SessionChatSlice {
  const id = sessionId ?? state.activeSessionId
  return id == null ? { ...makeSessionSlice(), ...projectionAsSlice(state) } : sliceForId(state, id)
}

/** The top-level projection read back as slice-shaped fields. */
function projectionAsSlice(state: ChatState): Partial<SessionChatSlice> {
  return {
    messages: state.messages,
    permissionMode: state.permissionMode,
    referencedPaths: state.referencedPaths,
    referencedWorkflowElements: state.referencedWorkflowElements,
    citedRefs: state.citedRefs,
    contextSelections: state.contextSelections,
    carriedPreambles: state.carriedPreambles,
    pendingCommandOverrides: state.pendingCommandOverrides,
    bookmarkedIds: state.bookmarkedIds,
    webSearchOnForNextSend: state.webSearchOnForNextSend,
    ephemeralSkillIds: state.ephemeralSkillIds,
    replyTo: state.replyTo,
  }
}

/** Write `patch` into the *active* session's slice (or just the top-level
 * projection when no session is active — the pre-session ephemeral case). */
function patchActiveState(state: ChatState, patch: Partial<SessionChatSlice>): Partial<ChatState> {
  const id = state.activeSessionId
  if (id == null) return { ...patch }
  return patchSliceState(state, id, patch)
}

interface ChatState {
  activeSessionId: string | null
  /**
   * Navigation epoch stamped each time the active session changes. Compared
   * against the UI store's `selectedGuildEpoch` so the desktop workspace knows
   * whether the active session or the guild was chosen more recently. Transient.
   */
  activeSessionEpoch: number
  /** Per-session slices for every open session (active + background panes). */
  sessions: Record<string, SessionChatSlice>
  /** Ordered list of open sessions (the tab strip). The active session is
   * always present. */
  openSessionIds: string[]
  /** Mounted chat surfaces, separate from navigation tabs. First pane owns dialogs. */
  paneIdsBySession: Record<string, string[]>
  /**
   * Headless holds (ADR-0204): sessions kept live with no surface mounted, by
   * holder id. A held session is "open" for event routing — its approvals wait
   * for a person instead of being auto-denied, and peer messages reach it — but
   * a hold never owns decisions (that stays with the first real pane).
   */
  backgroundHolds: Record<string, string[]>
  /** Session shown in the secondary split pane, or `null` when not split. */
  splitSessionId: string | null
  messages: UIMessage[]
  status: ChatStatus
  errorMessage: string | null
  /** Active session's structured failure, mirrored from its slice. */
  errorDiagnostic: CogniaDiagnostic | null
  pendingApprovals: PendingApproval[]
  /**
   * Live mirror of the active session's permissionMode. Cycled by the
   * composer's Shift+Tab handler; persisted to IndexedDB by the caller.
   * `null` means "fall back to character / app default".
   */
  permissionMode: PermissionMode | null
  /** Files / folders the user has @-mentioned in the current draft. */
  referencedPaths: FileReference[]
  /**
   * Workflow graph elements referenced for the next copilot turn (via the `@`
   * node/edge picker or the "reference selection" action). Cleared on send
   * (by the workflow chat tab) and on focus change. Empty in non-workflow chats.
   */
  referencedWorkflowElements: WorkflowElementRef[]
  /**
   * Remote documents (Feishu / Google Workspace, ADR-0134) cited by the draft.
   *
   * Their BODIES ride as staged attachments — this array only records provenance
   * (`<providerId>:<documentId>` + title + URL) so the sent message carries an
   * auditable `metadata.mentions` entry. A remote document leaves no `@…` token
   * in the text, so unlike every other mention kind it cannot be recovered by
   * re-parsing the message. Cleared on send with the attachments.
   */
  citedRefs: ContextRef[]
  /**
   * Material the user pointed at + commented on, staged as context chips for
   * the next send. Cleared on send (like attachments) and on focus change.
   *
   * Holds four kinds (artifact / file / comment / web) in one array rather than
   * four parallel ones: they share a chip bar, a formatter and a lifetime, and
   * splitting them would mean the composer prepending two context blocks and
   * the chip bar merging two sources. Only the artifact kind can be the send's
   * edit target — see `promoteContextSelection`.
   */
  contextSelections: ContextSelectionRef[]
  /** See {@link SessionChatSlice.carriedPreambles}. */
  carriedPreambles: CarriedPromptPreamble[]
  /** Frontmatter overrides from a recently-picked custom command; cleared on send. */
  pendingCommandOverrides: PendingCommandOverrides | null
  /**
   * In-memory bookmark set for the current session — message IDs the user has
   * starred. Cleared when the active session changes; not persisted across
   * restarts.
   */
  bookmarkedIds: string[]
  /**
   * Per-send web-search toggle. Set true by the composer's Globe button;
   * automatically cleared after each send. Cognia behavior: web search is
   * an opt-in for *one* message, not a sticky setting.
   */
  webSearchOnForNextSend: boolean
  /**
   * Per-message ephemeral skill ids — these get unioned with the active
   * character's skillIds in `resolveSendOptions` for the next send only,
   * then cleared. The composer's SkillPicker drives this.
   */
  ephemeralSkillIds: string[]
  /** Projection of the active slice's `replyTo`. */
  replyTo: MessageReplyTo | null
  /**
   * Per-session snapshot of the last send so a `session_ended` with a
   * transient error can re-issue the turn through the alias's fallback
   * chain without re-running `resolveSendOptions`. Cleared on a clean
   * session_ended and on session change. See `lib/claude/routing-fallback.ts`.
   */
  lastSendBySession: Record<string, LastSendCacheEntry>
  /**
   * Per-session edit target for the in-flight turn. Set when an artifact
   * selection chip is sent; consumed (and cleared) at turn-complete to stage
   * the AI revision as a review proposal. Not reset on focus change so a
   * background session's targeted edit survives a tab switch.
   */
  pendingArtifactEditTarget: Record<string, ArtifactEditTarget | null>
  /**
   * Map from `branchGroupId` → active `messageId` for the assistant-branches
   * subsystem. When the user regenerates a reply, the previous assistant
   * message is retained and a new one is appended; both rows share a
   * `metadata.branchGroupId`. This map tracks which sibling is currently
   * shown by the chat list. Cleared on session change; persisted to Dexie
   * by the caller (so the choice survives a reload).
   */
  activeBranchByGroup: Record<string, string>
  /**
   * True while the active session's history is being hydrated from Dexie
   * (`hooks/chat/use-sessions.ts`). Lets the chat pane show a loading state
   * instead of flashing the empty/welcome layout during the switch gap.
   */
  messagesLoading: boolean
  /**
   * Set when the Dexie history load throws. The chat pane surfaces this with a
   * retry affordance instead of silently leaving the conversation blank (which
   * looks like lost history). Cleared on a successful load or session change.
   */
  messagesLoadError: string | null
  /**
   * Monotonic counter bumped by `requestMessagesReload`. `useSessions` watches
   * it so the retry button can re-trigger the hydration effect.
   */
  messagesReloadNonce: number

  setActiveSession: (id: string | null) => void
  /**
   * Drop the active-session pointer WITHOUT stamping `activeSessionEpoch`.
   * `setActiveSession(null)` records "the user navigated to no conversation",
   * which the guild reconcile then reads as the newest navigation intent —
   * wrong when the clear was itself produced by the reconcile (welcome
   * intent / a guild with nothing to show): the bump would make the clear
   * outrank the intent that caused it. Shell-driven clears go through this;
   * user-driven clears (delete, archive, agent switch) keep `setActiveSession`.
   */
  clearActiveSession: () => void
  /** Add a session to the open-tab strip (no focus change). Idempotent. */
  openSession: (id: string) => void
  retainPane: (sessionId: string, paneId: string) => void
  releasePane: (sessionId: string, paneId: string) => void
  /** Keep a session live with no surface mounted. Idempotent per holder. */
  holdInBackground: (sessionId: string, holderId: string) => void
  /**
   * Drop one holder. When the last hold goes and nothing else keeps the
   * session (tab, pane, focus) and it is idle, its slice is discarded.
   */
  releaseBackgroundHold: (sessionId: string, holderId: string) => void
  /** Close a session pane: drop its slice + tab, clear split if it held it,
   * and re-focus the next open session when the active one was closed. */
  closeSession: (id: string) => void
  /** Set (or clear with `null`) the secondary split-pane session. */
  setSplitSessionId: (id: string | null) => void
  setMessages: (msgs: UIMessage[]) => void
  appendMessage: (msg: UIMessage) => void
  /**
   * Append into a NAMED session's slice.
   *
   * `appendMessage` writes to whichever session has focus, which is right for
   * the one-pane case and wrong for every surface that belongs to a specific
   * conversation. In split view the unfocused pane's composer echoed its slash
   * command results into the *other* pane's transcript, and those echoes are
   * persisted messages — the mistake outlived the session.
   */
  appendMessageToSession: (sessionId: string | null, msg: UIMessage) => void
  /**
   * Replace a NAMED session's message array. Same reason as
   * `appendMessageToSession`: a producer that knows which conversation it is
   * rewriting must not be routed through focus.
   */
  replaceMessagesForSession: (sessionId: string | null, msgs: UIMessage[]) => void
  replaceMessages: (msgs: UIMessage[]) => void
  setMessagesLoading: (v: boolean) => void
  setMessagesLoadError: (msg: string | null) => void
  /** Re-trigger the active session's history load (retry after a load error). */
  requestMessagesReload: () => void
  setStatus: (s: ChatStatus) => void
  setError: (msg: string | null) => void
  // ── Session-scoped variants (route by id regardless of focus) ────────────
  // Used by `use-agent-chat`'s event loop so a background open session keeps
  // streaming into its own slice without disturbing the focused pane.
  setSessionMessages: (id: string, msgs: UIMessage[]) => void
  appendSessionMessage: (id: string, msg: UIMessage) => void
  replaceSessionMessages: (id: string, msgs: UIMessage[]) => void
  /** Merge durable records into one session by id without dropping unrelated messages. */
  upsertSessionMessages: (id: string, msgs: readonly UIMessage[]) => void
  setSessionMessagesLoading: (id: string, v: boolean) => void
  setSessionMessagesLoadError: (id: string, msg: string | null) => void
  requestSessionMessagesReload: (id: string) => void
  /**
   * Move one session's turn status. `opts.startedAt` is when the turn REALLY
   * started, for a status this realm did not start itself (a Host reporting a
   * turn that has been running since before this client attached): on the
   * fresh idle/error → busy edge it seeds the run clock from that instant
   * instead of "now", so a restored turn's elapsed timer does not count from
   * app launch. Ignored on any other edge, and clamped to `Date.now()` so a
   * skewed remote clock cannot produce a negative elapsed.
   */
  setSessionStatus: (id: string, s: ChatStatus, opts?: SessionStatusOptions) => void
  /**
   * @deprecated Emit a `CogniaDiagnostic` and call `setSessionDiagnostic`.
   * A bare string loses the code, severity, retryability and actions, forcing
   * the renderer to guess them back from English prose.
   */
  setSessionError: (id: string, msg: string | null) => void
  /** Structured failure for a session. Mirrors `message` onto `errorMessage`. */
  setSessionDiagnostic: (id: string, diagnostic: CogniaDiagnostic | null) => void
  /** Append a steer message to a session's queue (typed while it was busy). */
  enqueueSteer: (id: string, entry: SteerEntry) => void
  /** Remove a single queued steer entry by its id (no-op if absent). */
  removeSteerEntry: (id: string, entryId: string) => void
  /** Replace the text of a single queued steer entry (keeps its blocks). */
  updateSteerEntry: (id: string, entryId: string, text: string) => void
  /**
   * Move a queued steer entry by `delta` slots (-1 = earlier, +1 = later).
   * The queue drains in order into one framed turn, so its order is what the
   * model reads — this is how the user reorders that. Clamped at both ends and
   * a no-op for an unknown id.
   */
  moveSteerEntry: (id: string, entryId: string, delta: number) => void
  /** Drop all queued steer messages for a session. */
  clearSteerQueue: (id: string) => void
  /** Record (or clear, with null) the user message waiting for admission. */
  setSessionQueuedTurn: (id: string, messageId: string | null) => void
  /** Fold a session's latest messages into its per-tool timing map (Run Panel). */
  syncToolTimestamps: (id: string, messages: readonly UIMessage[]) => void
  setSessionActiveBranch: (id: string, branchGroupId: string, messageId: string) => void
  hydrateSessionActiveBranches: (id: string, map: Record<string, string>) => void
  /** Append an approval, routed by `approval.sessionId` (per-session queue). */
  pushApproval: (approval: PendingApproval, options?: { restoreStatus?: ChatStatus }) => void
  /** Drop the approval with `requestId`. When `sessionId` is omitted the slice
   * holding it is located by scan. */
  clearApproval: (requestId: string, sessionId?: string) => void
  /** Mark the approval `interrupted` (the sidecar waiter died; the tool was
   * already denied). The entry stays until Dismiss (`clearApproval`) so the UI
   * shows an honest notice instead of a silently vanishing dialog. Restores
   * `awaiting_approval` → `streaming` when no live approvals remain. */
  markApprovalInterrupted: (requestId: string, sessionId?: string, reason?: string) => void
  /**
   * Every composer-draft action takes an optional trailing `sessionId`. Omitted
   * it means "the focused conversation", which is what a single-pane surface
   * wants. The composer passes its OWN id through `ComposerSessionContext`, so
   * the unfocused split pane writes to its own conversation instead of the
   * one beside it.
   */
  setPermissionMode: (mode: PermissionMode | null, sessionId?: string | null) => void
  addReferencedPath: (ref: FileReference, sessionId?: string | null) => void
  removeReferencedPath: (absolute: string, sessionId?: string | null) => void
  /** Stage a workflow element as a reference chip for the next copilot turn. */
  addCitedRef: (ref: ContextRef, sessionId?: string | null) => void
  removeCitedRef: (id: string, sessionId?: string | null) => void
  /** Aim the next send at a message (a row's reply action). `null` clears. */
  setReplyTo: (replyTo: MessageReplyTo | null, sessionId?: string | null) => void
  addReferencedWorkflowElement: (ref: WorkflowElementRef, sessionId?: string | null) => void
  removeReferencedWorkflowElement: (
    type: "node" | "edge",
    id: string,
    sessionId?: string | null
  ) => void
  clearReferencedWorkflowElements: (sessionId?: string | null) => void
  /** Stage a selection (of any kind) as a context chip for the next send. */
  addContextSelection: (selection: ContextSelectionRef, sessionId?: string | null) => void
  /** Remove a staged selection (by index, since snapshots can repeat). */
  removeContextSelection: (index: number, sessionId?: string | null) => void
  /**
   * Swap a staged selection for a re-read version of itself, in place — or drop
   * it (`next: null`).
   *
   * Addressed by the OBJECT that was read, not by an index or an identity. Every
   * caller rebuilds a chip across an await (a freshness check, a refresh, a
   * widen, a member removal, a restored draft's re-check), and by the time the
   * result lands the list may have been reordered, shortened or re-picked. An
   * index then names whichever chip slid into that slot, and an identity names a
   * NEWER version of the same reference the user picked meanwhile. The object is
   * the version the result was computed from: if it is no longer staged, the
   * result is stale and nothing is written. Returns whether a write happened.
   *
   * Position is load-bearing (the first artifact chip is the send's edit
   * target), so a replacement keeps its slot. If the new version now names the
   * same reference as another chip — a combined reference shrunk to the one
   * message already staged on its own — the other chip goes, so one reference
   * is never sent twice.
   */
  replaceContextSelection: (
    expected: ContextSelectionRef,
    next: ContextSelectionRef | null,
    sessionId?: string | null
  ) => boolean
  /**
   * Move a staged selection to the front, making it the send's edit target.
   *
   * Only the first *artifact* selection becomes `pendingArtifactEditTarget` —
   * the rest contribute context alone — so with more than one staged, which
   * artifact receives the AI's per-hunk revision proposal has to be the user's
   * choice rather than whichever chip happened to be staged first. A non-artifact
   * selection can never hold the target (there is nothing to diff a proposal
   * against), so the composer skips past those rather than reading index 0.
   */
  promoteContextSelection: (index: number, sessionId?: string | null) => void
  clearContextSelections: (sessionId?: string | null) => void
  /** Add envelopes carried over from a put-back message (see `carriedPreambles`). */
  addCarriedPreambles: (preambles: CarriedPromptPreamble[], sessionId?: string | null) => void
  removeCarriedPreamble: (index: number, sessionId?: string | null) => void
  clearCarriedPreambles: (sessionId?: string | null) => void
  setPendingCommandOverrides: (
    overrides: PendingCommandOverrides | null,
    sessionId?: string | null
  ) => void
  toggleBookmark: (messageId: string) => void
  setWebSearchOnForNextSend: (v: boolean, sessionId?: string | null) => void
  setEphemeralSkillIds: (ids: string[], sessionId?: string | null) => void
  toggleEphemeralSkill: (id: string, sessionId?: string | null) => void
  clearEphemeralSkillIds: (sessionId?: string | null) => void
  /** Drop ids from the ephemeral attachment list (e.g. after a skill is deleted). */
  removeEphemeralSkillIds: (ids: string[]) => void
  setLastSend: (sessionId: string, entry: LastSendCacheEntry) => void
  receiveSessionPromptPrediction: (sessionId: string, turnId: string, text: string) => void
  bumpLastSendAttempt: (sessionId: string) => void
  markLastSendCommitted: (sessionId: string) => void
  clearLastSend: (sessionId: string) => void
  /** Set (or clear with `null`) the artifact edit target for a session's turn. */
  setPendingArtifactEditTarget: (sessionId: string, target: ArtifactEditTarget | null) => void
  /** Mark `messageId` as the visible branch within `branchGroupId`. */
  setActiveBranch: (branchGroupId: string, messageId: string) => void
  /** Replace the full active-branch map (used on Dexie hydration). */
  hydrateActiveBranches: (map: Record<string, string>) => void
  clear: () => void
}

export const useChatStore = create<ChatState>((set) => ({
  activeSessionId: null,
  activeSessionEpoch: 0,
  sessions: {},
  openSessionIds: [],
  paneIdsBySession: {},
  backgroundHolds: {},
  splitSessionId: null,
  messages: [],
  status: "idle",
  errorMessage: null,
  errorDiagnostic: null,
  pendingApprovals: [],
  permissionMode: null,
  referencedPaths: [],
  referencedWorkflowElements: [],
  citedRefs: [],
  contextSelections: [],
  carriedPreambles: [],
  pendingCommandOverrides: null,
  bookmarkedIds: [],
  webSearchOnForNextSend: false,
  ephemeralSkillIds: [],
  replyTo: null,
  lastSendBySession: {},
  pendingArtifactEditTarget: {},
  activeBranchByGroup: {},
  messagesLoading: false,
  messagesLoadError: null,
  messagesReloadNonce: 0,

  setActiveSession: (id) => {
    // The welcome's draft (ADR-0270 §7) belongs to one visit of the welcome:
    // any change of focus ends it, like the no-session projection below ends
    // the permission draft.
    resetNewChatDraft()
    set((s) => {
      // No composer-state reset here any more. These fields used to be wiped on
      // every focus change, on the theory that they belong to "the pane you're
      // typing in" — but they belong to the CONVERSATION you were composing to,
      // and throwing away a half-built @-mention set because the user glanced
      // at another conversation was never what anyone wanted. They now live in
      // the slice, so switching focus re-projects the target's own values and
      // switching back finds the draft context intact. `EMPTY_PROJECTION`
      // covers the no-session case.
      // Stamp the switch so the desktop workspace can tell whether the session
      // or the guild was the more recent navigation intent.
      const activeSessionEpoch = nextNavEpoch()
      if (id == null) {
        chatSwitchPerformance.cancel?.()
        return { activeSessionId: null, activeSessionEpoch, ...EMPTY_PROJECTION }
      }
      const existed = Boolean(s.sessions[id])
      // Start the switch clock here, at the focus itself: everything after
      // (the pane's render, the history read) is the user's wait.
      if (id !== s.activeSessionId) {
        chatSwitchPerformance.begin(id, existed ? "reopen" : "first-open")
      }
      // A freshly-focused (never-opened) session seeds a loading slice so the
      // history hydration spinner shows; an already-open session keeps its
      // accumulated (possibly mid-stream) slice verbatim.
      const slice = s.sessions[id] ?? makeSessionSlice(true)
      const baseSessions = existed ? s.sessions : { ...s.sessions, [id]: slice }
      const openSessionIds = s.openSessionIds.includes(id)
        ? s.openSessionIds
        : [...s.openSessionIds, id]
      const sessions = pruneIdleSessionSlices(baseSessions, openSessionIds, {
        activeId: id,
        splitSessionId: s.splitSessionId,
        paneIdsBySession: s.paneIdsBySession,
        backgroundHolds: s.backgroundHolds,
      })
      return {
        activeSessionId: id,
        activeSessionEpoch,
        sessions,
        openSessionIds,
        ...projectSlice(slice),
      }
    })
  },
  clearActiveSession: () => {
    resetNewChatDraft()
    set({ activeSessionId: null, ...EMPTY_PROJECTION })
  },
  openSession: (id) =>
    set((s) => {
      if (s.openSessionIds.includes(id)) return s
      const sessions = s.sessions[id] ? s.sessions : { ...s.sessions, [id]: makeSessionSlice() }
      return { openSessionIds: [...s.openSessionIds, id], sessions }
    }),
  retainPane: (sessionId, paneId) =>
    set((s) => {
      const panes = s.paneIdsBySession[sessionId] ?? []
      if (panes.includes(paneId)) return s
      return {
        paneIdsBySession: { ...s.paneIdsBySession, [sessionId]: [...panes, paneId] },
        sessions: s.sessions[sessionId]
          ? s.sessions
          : { ...s.sessions, [sessionId]: makeSessionSlice() },
      }
    }),
  releasePane: (sessionId, paneId) =>
    set((s) => {
      const panes = s.paneIdsBySession[sessionId]
      if (!panes?.includes(paneId)) return s
      const paneIdsBySession = { ...s.paneIdsBySession }
      const remaining = panes.filter((id) => id !== paneId)
      if (remaining.length) paneIdsBySession[sessionId] = remaining
      else delete paneIdsBySession[sessionId]
      // Closing a surface does not close its tab or discard a live turn/draft.
      return { paneIdsBySession }
    }),
  holdInBackground: (sessionId, holderId) =>
    set((s) => {
      const holders = s.backgroundHolds[sessionId] ?? []
      if (holders.includes(holderId)) return s
      return {
        backgroundHolds: { ...s.backgroundHolds, [sessionId]: [...holders, holderId] },
        sessions: s.sessions[sessionId]
          ? s.sessions
          : { ...s.sessions, [sessionId]: makeSessionSlice() },
      }
    }),
  releaseBackgroundHold: (sessionId, holderId) =>
    set((s) => {
      const holders = s.backgroundHolds[sessionId]
      if (!holders?.includes(holderId)) return s
      const backgroundHolds = { ...s.backgroundHolds }
      const remaining = holders.filter((id) => id !== holderId)
      if (remaining.length) backgroundHolds[sessionId] = remaining
      else delete backgroundHolds[sessionId]
      const slice = s.sessions[sessionId]
      const stillKept =
        remaining.length > 0 ||
        s.openSessionIds.includes(sessionId) ||
        Boolean(s.paneIdsBySession[sessionId]?.length) ||
        s.activeSessionId === sessionId
      // Only an idle, unkept slice is discarded — a live turn or a pending ask
      // outlives its hold until someone opens the session.
      if (stillKept || !slice || slice.status !== "idle" || slice.pendingApprovals.length) {
        return { backgroundHolds }
      }
      const sessions = { ...s.sessions }
      delete sessions[sessionId]
      sessionLastVisited.delete(sessionId)
      const lastSendBySession = { ...s.lastSendBySession }
      delete lastSendBySession[sessionId]
      return { backgroundHolds, sessions, lastSendBySession }
    }),
  closeSession: (id) =>
    set((s) => {
      const openSessionIds = s.openSessionIds.filter((x) => x !== id)
      const sessions = { ...s.sessions }
      const retained = Boolean(s.paneIdsBySession[id]?.length || s.backgroundHolds[id]?.length)
      if (!retained) {
        delete sessions[id]
        sessionLastVisited.delete(id)
        clearComputerUsePipSession(id, true)
      }
      const lastSendBySession = { ...s.lastSendBySession }
      if (!retained) delete lastSendBySession[id]
      const splitSessionId = s.splitSessionId === id ? null : s.splitSessionId
      const base = { openSessionIds, sessions, lastSendBySession, splitSessionId }
      if (s.activeSessionId !== id) return base
      // Focus moves, so the welcome's draft ends as it does in `setActiveSession`.
      resetNewChatDraft()
      // Closed the focused pane — re-focus the rightmost remaining tab.
      const nextActive = openSessionIds[openSessionIds.length - 1] ?? null
      if (nextActive == null) {
        return { ...base, activeSessionId: null, ...EMPTY_PROJECTION }
      }
      return {
        ...base,
        activeSessionId: nextActive,
        ...projectSlice(sessions[nextActive] ?? makeSessionSlice()),
      }
    }),
  setSplitSessionId: (id) => set({ splitSessionId: id }),
  // A successful hydration / replacement clears the transient load flags.
  setMessages: (msgs) =>
    set((s) =>
      // History load is the one place bookmarks re-enter memory: only the
      // persisted flag knows which turns were starred. It goes INTO the slice
      // rather than onto the top level beside it — a top-level-only write
      // looked right until the next focus switch re-projected the stale slice
      // value over it and the stars vanished.
      patchActiveState(s, {
        messages: msgs,
        messagesLoading: false,
        messagesLoadError: null,
        bookmarkedIds: deriveBookmarkedIds(msgs, s.sessions, s.activeSessionId),
      })
    ),
  appendMessage: (msg) => set((s) => patchActiveState(s, { messages: [...s.messages, msg] })),
  appendMessageToSession: (sessionId, msg) =>
    set((s) =>
      // A null id is the pre-session ephemeral case, which only the projection
      // has — deferring to `patchActiveState` keeps that path unchanged.
      sessionId == null
        ? patchActiveState(s, { messages: [...s.messages, msg] })
        : patchSliceState(s, sessionId, { messages: [...sliceForId(s, sessionId).messages, msg] })
    ),
  replaceMessages: (msgs) => set((s) => patchActiveState(s, { messages: msgs })),
  replaceMessagesForSession: (sessionId, msgs) =>
    set((s) => {
      const targetId = sessionId ?? s.activeSessionId
      const ttftPatch = targetId ? maybeStampFirstToken(sliceForId(s, targetId), msgs) : undefined
      return patchComposerState(s, sessionId, { messages: msgs, ...ttftPatch })
    }),
  setMessagesLoading: (v) => set((s) => patchActiveState(s, { messagesLoading: v })),
  setMessagesLoadError: (msg) =>
    set((s) => patchActiveState(s, { messagesLoadError: msg, messagesLoading: false })),
  requestMessagesReload: () =>
    set((s) =>
      patchActiveState(s, {
        messagesReloadNonce: s.messagesReloadNonce + 1,
        messagesLoading: true,
        messagesLoadError: null,
      })
    ),
  setStatus: (st) =>
    set((s) => {
      const id = s.activeSessionId
      return patchActiveState(
        s,
        id
          ? {
              ...statusPatch(s, id, st),
              ...(st !== "awaiting_approval" ? { approvalReturnStatus: null } : {}),
            }
          : { status: st }
      )
    }),
  setError: (msg) =>
    set((s) => {
      const next: ChatStatus = msg ? "error" : "idle"
      const id = s.activeSessionId
      return patchActiveState(s, {
        errorMessage: msg,
        errorDiagnostic: null,
        ...(id
          ? statusPatch(s, id, next, { retryable: isRecoverableChatFailure(null, msg) })
          : { status: next }),
      })
    }),
  setSessionMessages: (id, msgs) =>
    set((s) => {
      const slice = sliceForId(s, id)
      const ttftPatch = maybeStampFirstToken(slice, msgs)
      return patchSliceState(s, id, {
        messages: msgs,
        messagesLoading: false,
        messagesLoadError: null,
        ...ttftPatch,
      })
    }),
  appendSessionMessage: (id, msg) =>
    set((s) => {
      const slice = sliceForId(s, id)
      const nextMsgs = [...slice.messages, msg]
      const ttftPatch = maybeStampFirstToken(slice, nextMsgs)
      return patchSliceState(s, id, { messages: nextMsgs, ...ttftPatch })
    }),
  replaceSessionMessages: (id, msgs) =>
    set((s) => {
      const slice = sliceForId(s, id)
      const previous =
        (slice.activeTurnMessageId &&
          slice.messages.findLast((message) => message.id === slice.activeTurnMessageId)) ||
        lastUserMessage(selectVisibleMessages(slice.messages, slice.activeBranchByGroup))
      let messages = msgs
      if (previous) {
        const index = msgs.findLastIndex((message) => message.id === previous.id)
        const message = msgs[index]
        if (message && message !== previous) {
          const metadata = mergeChatTurnMetadata(
            message.metadata as Record<string, unknown> | undefined,
            previous.metadata as Record<string, unknown> | undefined
          )
          if (metadata !== message.metadata) {
            messages = msgs.slice()
            messages[index] = { ...message, metadata }
          }
        }
      }
      const ttftPatch = maybeStampFirstToken(slice, messages)
      return patchSliceState(s, id, { messages, ...ttftPatch })
    }),
  upsertSessionMessages: (id, msgs) =>
    set((s) => {
      const createdAtOf = (message: UIMessage): number | null => {
        const meta = (message as { metadata?: { createdAt?: unknown } }).metadata
        return typeof meta?.createdAt === "number" && Number.isFinite(meta.createdAt)
          ? meta.createdAt
          : null
      }
      const existing = sliceForId(s, id).messages
      const incoming = new Map(msgs.map((message) => [message.id, message]))
      const existingIds = new Set(existing.map((message) => message.id))
      const messages = existing.map((message) => incoming.get(message.id) ?? message)
      for (const message of msgs) {
        if (existingIds.has(message.id)) continue
        const msgTime = createdAtOf(message)
        if (msgTime == null) {
          messages.push(message)
          continue
        }
        const insertAt = messages.findIndex((candidate) => {
          const candidateTime = createdAtOf(candidate)
          return candidateTime != null && candidateTime > msgTime
        })
        if (insertAt < 0) messages.push(message)
        else messages.splice(insertAt, 0, message)
      }
      const ttftPatch = maybeStampFirstToken(sliceForId(s, id), messages)
      return patchSliceState(s, id, { messages, ...ttftPatch })
    }),
  setSessionMessagesLoading: (id, v) => set((s) => patchSliceState(s, id, { messagesLoading: v })),
  setSessionMessagesLoadError: (id, msg) =>
    set((s) => patchSliceState(s, id, { messagesLoadError: msg, messagesLoading: false })),
  requestSessionMessagesReload: (id) =>
    set((s) =>
      patchSliceState(s, id, {
        messagesReloadNonce: sliceForId(s, id).messagesReloadNonce + 1,
        messagesLoading: true,
        messagesLoadError: null,
      })
    ),
  setSessionStatus: (id, st, opts) =>
    set((s) =>
      patchSliceState(s, id, {
        ...statusPatch(s, id, st, opts),
        ...(st !== "awaiting_approval" ? { approvalReturnStatus: null } : {}),
      })
    ),
  setSessionError: (id, msg) =>
    set((s) =>
      patchSliceState(s, id, {
        errorMessage: msg,
        // Clearing the structured half too: a legacy string write must never
        // leave a stale diagnostic behind describing a different failure.
        errorDiagnostic: null,
        ...statusPatch(s, id, msg ? "error" : "idle", {
          retryable: isRecoverableChatFailure(null, msg),
        }),
      })
    ),
  setSessionDiagnostic: (id, diagnostic) =>
    set((s) =>
      patchSliceState(s, id, {
        errorDiagnostic: diagnostic,
        // Mirror the raw text onto the legacy field so subscribers that read
        // store state directly — `use-session-notifications`, the desktop
        // workspace toast — keep working untouched during the migration.
        errorMessage: diagnostic?.message ?? null,
        ...statusPatch(s, id, diagnostic ? "error" : "idle", {
          retryable: isRecoverableChatFailure(diagnostic),
        }),
      })
    ),
  enqueueSteer: (id, entry) =>
    set((s) =>
      patchSliceState(s, id, { steerQueue: insertSteerEntry(sliceForId(s, id).steerQueue, entry) })
    ),
  removeSteerEntry: (id, entryId) =>
    set((s) => {
      const queue = sliceForId(s, id).steerQueue
      const next = queue.filter((e) => e.id !== entryId)
      return next.length === queue.length ? s : patchSliceState(s, id, { steerQueue: next })
    }),
  updateSteerEntry: (id, entryId, text) =>
    set((s) => {
      const queue = sliceForId(s, id).steerQueue
      if (!queue.some((e) => e.id === entryId)) return s
      const next = queue.map((e) => (e.id === entryId ? { ...e, text } : e))
      return patchSliceState(s, id, { steerQueue: next })
    }),
  moveSteerEntry: (id, entryId, delta) =>
    set((s) => {
      const queue = sliceForId(s, id).steerQueue
      const from = queue.findIndex((e) => e.id === entryId)
      if (from < 0) return s
      const to = from + delta
      if (to < 0 || to >= queue.length || to === from) return s
      // People stay ahead of derived entries: a move only reorders within
      // its own group (ADR-0252 §5).
      if (isDerivedEntry(queue[from]) !== isDerivedEntry(queue[to])) return s
      const next = [...queue]
      const [moved] = next.splice(from, 1)
      next.splice(to, 0, moved)
      return patchSliceState(s, id, { steerQueue: next })
    }),
  clearSteerQueue: (id) =>
    set((s) =>
      sliceForId(s, id).steerQueue.length === 0 ? s : patchSliceState(s, id, { steerQueue: [] })
    ),
  setSessionQueuedTurn: (id, messageId) =>
    set((s) =>
      sliceForId(s, id).queuedTurnMessageId === messageId
        ? s
        : patchSliceState(s, id, { queuedTurnMessageId: messageId })
    ),
  syncToolTimestamps: (id, messages) =>
    set((s) => {
      const prev = sliceForId(s, id).toolTimestamps
      const next = nextToolTimestamps(prev, messages, Date.now())
      return next === prev ? s : patchSliceState(s, id, { toolTimestamps: next })
    }),
  setSessionActiveBranch: (id, branchGroupId, messageId) =>
    set((s) => {
      const slice = sliceForId(s, id)
      if (slice.activeBranchByGroup[branchGroupId] === messageId) return s
      return patchSliceState(s, id, {
        activeBranchByGroup: { ...slice.activeBranchByGroup, [branchGroupId]: messageId },
      })
    }),
  hydrateSessionActiveBranches: (id, map) =>
    set((s) => patchSliceState(s, id, { activeBranchByGroup: { ...map } })),
  pushApproval: (approval, options) =>
    set((s) => {
      // Team tool approvals arrive tagged with the *sub-session* id
      // (`…::char::…`); dispatched-subagent approvals arrive on an ephemeral
      // session id. Bucket both under the session the user is looking at (the
      // parent team session / parent chat) so the active-session projection and
      // per-pane inline gates can see them; `approval.sessionId` keeps the
      // sub-session/ephemeral id for approveTool routing.
      const bucketId = resolveApprovalBucket(approval.sessionId)
      const slice = sliceForId(s, bucketId)
      if (
        slice.pendingApprovals.some(
          (pending) =>
            pending.requestId === approval.requestId && pending.sessionId === approval.sessionId
        )
      )
        return s
      const stamped: PendingApproval = { requestedAt: Date.now(), ...approval }
      const hadLiveApproval = slice.pendingApprovals.some((a) => a.status !== "interrupted")
      const approvalReturnStatus: ChatStatus = hadLiveApproval
        ? options?.restoreStatus === undefined
          ? "streaming"
          : (slice.approvalReturnStatus ?? options.restoreStatus)
        : (options?.restoreStatus ?? "streaming")
      // Durable mirror: persist the ask so a crash/restart surfaces it as
      // interrupted instead of dropping it silently.
      writeApprovalJournal((j) => j.record(toPersistedApproval(stamped, bucketId)))
      return patchSliceState(s, bucketId, {
        pendingApprovals: [...slice.pendingApprovals, stamped],
        approvalReturnStatus,
        ...statusPatch(s, bucketId, "awaiting_approval"),
      })
    }),
  clearApproval: (requestId, sessionId) =>
    set((s) => {
      const targetId = findApprovalBucket(s, requestId, sessionId)
      if (targetId == null) return s
      const slice = sliceForId(s, targetId)
      const next = slice.pendingApprovals.filter((a) => a.requestId !== requestId)
      if (next.length === slice.pendingApprovals.length) return s
      writeApprovalJournal((j) => j.settle(requestId))
      const liveRemain = next.some((a) => a.status !== "interrupted")
      const nextStatus: ChatStatus =
        !liveRemain && slice.status === "awaiting_approval"
          ? (slice.approvalReturnStatus ?? "streaming")
          : slice.status
      return patchSliceState(s, targetId, {
        pendingApprovals: next,
        approvalReturnStatus: liveRemain ? slice.approvalReturnStatus : null,
        ...statusPatch(s, targetId, nextStatus),
      })
    }),
  markApprovalInterrupted: (requestId, sessionId, reason) =>
    set((s) => {
      const resolvedBucket = findApprovalBucket(s, requestId, sessionId)
      if (resolvedBucket == null) return s
      const slice = sliceForId(s, resolvedBucket)
      let changed = false
      const next = slice.pendingApprovals.map((a) => {
        if (a.requestId !== requestId || a.status === "interrupted") return a
        changed = true
        return { ...a, status: "interrupted" as const, interruptReason: reason ?? "interrupted" }
      })
      if (!changed) return s
      writeApprovalJournal((j) => j.interrupt(requestId, reason))
      const liveRemain = next.some((a) => a.status !== "interrupted")
      const nextStatus: ChatStatus =
        !liveRemain && slice.status === "awaiting_approval"
          ? (slice.approvalReturnStatus ?? "streaming")
          : slice.status
      return patchSliceState(s, resolvedBucket, {
        pendingApprovals: next,
        approvalReturnStatus: liveRemain ? slice.approvalReturnStatus : null,
        ...statusPatch(s, resolvedBucket, nextStatus),
      })
    }),
  setPermissionMode: (mode, sessionId) =>
    set((s) => patchComposerState(s, sessionId, { permissionMode: mode })),
  addReferencedPath: (ref, sessionId) =>
    set((s) => {
      const current = composerSlice(s, sessionId).referencedPaths
      return current.some((r) => r.absolute === ref.absolute)
        ? s
        : patchComposerState(s, sessionId, { referencedPaths: [...current, ref] })
    }),
  addContextSelection: (selection, sessionId) =>
    set((s) => {
      const current = composerSlice(s, sessionId).contextSelections
      // Staging the same reference again (⌘K after `@`, a multi-select that
      // overlaps an earlier pick) refreshes it in place instead of sending its
      // body twice. Position is kept, so the artifact edit-target order and the
      // user's arrangement of the chips survive.
      const identity = contextSelectionIdentity(selection)
      const at = current.findIndex((existing) => contextSelectionIdentity(existing) === identity)
      if (at < 0) {
        return patchComposerState(s, sessionId, { contextSelections: [...current, selection] })
      }
      const next = [...current]
      next[at] = selection
      return patchComposerState(s, sessionId, { contextSelections: next })
    }),
  removeContextSelection: (index, sessionId) =>
    set((s) => {
      const current = composerSlice(s, sessionId).contextSelections
      return index < 0 || index >= current.length
        ? s
        : patchComposerState(s, sessionId, {
            contextSelections: current.filter((_, i) => i !== index),
          })
    }),
  replaceContextSelection: (expected, replacement, sessionId) => {
    let written = false
    set((s) => {
      const current = composerSlice(s, sessionId).contextSelections
      const index = current.indexOf(expected)
      if (index < 0) return s
      written = true
      if (replacement === null) {
        return patchComposerState(s, sessionId, {
          contextSelections: current.filter((_, i) => i !== index),
        })
      }
      const identity = contextSelectionIdentity(replacement)
      const next = current.flatMap((selection, i) =>
        i === index
          ? [replacement]
          : contextSelectionIdentity(selection) === identity
            ? []
            : [selection]
      )
      return patchComposerState(s, sessionId, { contextSelections: next })
    })
    return written
  },
  promoteContextSelection: (index, sessionId) =>
    set((s) => {
      const current = composerSlice(s, sessionId).contextSelections
      if (index <= 0 || index >= current.length) return s
      const next = [...current]
      const [promoted] = next.splice(index, 1)
      next.unshift(promoted)
      return patchComposerState(s, sessionId, { contextSelections: next })
    }),
  clearContextSelections: (sessionId) =>
    set((s) =>
      composerSlice(s, sessionId).contextSelections.length === 0
        ? s
        : patchComposerState(s, sessionId, { contextSelections: [] })
    ),
  addCarriedPreambles: (preambles, sessionId) =>
    set((s) => {
      if (preambles.length === 0) return s
      const current = composerSlice(s, sessionId).carriedPreambles
      // The same envelope put back twice is one envelope.
      const fresh = preambles.filter(
        (incoming) => !current.some((held) => held.preamble === incoming.preamble)
      )
      return fresh.length === 0
        ? s
        : patchComposerState(s, sessionId, { carriedPreambles: [...current, ...fresh] })
    }),
  removeCarriedPreamble: (index, sessionId) =>
    set((s) =>
      patchComposerState(s, sessionId, {
        carriedPreambles: composerSlice(s, sessionId).carriedPreambles.filter(
          (_, i) => i !== index
        ),
      })
    ),
  clearCarriedPreambles: (sessionId) =>
    set((s) =>
      composerSlice(s, sessionId).carriedPreambles.length === 0
        ? s
        : patchComposerState(s, sessionId, { carriedPreambles: [] })
    ),
  removeReferencedPath: (absolute, sessionId) =>
    set((s) =>
      patchComposerState(s, sessionId, {
        referencedPaths: composerSlice(s, sessionId).referencedPaths.filter(
          (r) => r.absolute !== absolute
        ),
      })
    ),
  setPendingCommandOverrides: (overrides, sessionId) =>
    set((s) => patchComposerState(s, sessionId, { pendingCommandOverrides: overrides })),
  addCitedRef: (ref, sessionId) =>
    set((s) => {
      const current = composerSlice(s, sessionId).citedRefs
      return current.some((r) => r.id === ref.id)
        ? s
        : patchComposerState(s, sessionId, { citedRefs: [...current, ref] })
    }),
  removeCitedRef: (id, sessionId) =>
    set((s) =>
      patchComposerState(s, sessionId, {
        citedRefs: composerSlice(s, sessionId).citedRefs.filter((r) => r.id !== id),
      })
    ),
  setReplyTo: (replyTo, sessionId) =>
    set((s) =>
      composerSlice(s, sessionId).replyTo === replyTo
        ? s
        : patchComposerState(s, sessionId, { replyTo })
    ),
  addReferencedWorkflowElement: (ref, sessionId) =>
    set((s) => {
      const current = composerSlice(s, sessionId).referencedWorkflowElements
      return current.some((r) => r.type === ref.type && r.id === ref.id)
        ? s
        : patchComposerState(s, sessionId, { referencedWorkflowElements: [...current, ref] })
    }),
  removeReferencedWorkflowElement: (type, id, sessionId) =>
    set((s) =>
      patchComposerState(s, sessionId, {
        referencedWorkflowElements: composerSlice(s, sessionId).referencedWorkflowElements.filter(
          (r) => !(r.type === type && r.id === id)
        ),
      })
    ),
  clearReferencedWorkflowElements: (sessionId) =>
    set((s) =>
      composerSlice(s, sessionId).referencedWorkflowElements.length === 0
        ? s
        : patchComposerState(s, sessionId, { referencedWorkflowElements: [] })
    ),
  toggleBookmark: (messageId) =>
    set((s) => {
      const next = !s.bookmarkedIds.includes(messageId)
      const bookmarkedIds = next
        ? [...s.bookmarkedIds, messageId]
        : s.bookmarkedIds.filter((id) => id !== messageId)

      // Route by the session that actually holds the message: split view means
      // the starred message may live in an unfocused pane, and persisting it
      // against the *active* id would write to the wrong conversation (or
      // nowhere), leaving a star that reads as saved and isn't.
      const owner = findMessageOwner(s, messageId)
      // No owner (a message not held by any open slice): the projected list is
      // all there is to update.
      if (owner == null) return patchActiveState(s, { bookmarkedIds })

      // Mirror onto the message's own metadata as well as writing it through.
      // `persistMessages` rewrites each row's metadata blob from the in-memory
      // message, and `updateMessageMetadata` invalidates the persist snapshot
      // (forcing exactly such a rewrite) — so a Dexie-only write would be
      // clobbered by the next turn. Both, or neither.
      const idx = owner.messages.findIndex((m) => m.id === messageId)
      const target = owner.messages[idx]
      const meta = (target as { metadata?: Record<string, unknown> }).metadata ?? {}
      const messages = owner.messages.slice()
      messages[idx] = { ...target, metadata: { ...meta, bookmarked: next } } as UIMessage

      writeBookmark(owner.sessionId, messageId, next)

      // Three writes into possibly-different slices, each building on the
      // previous `sessions` map or it drops the earlier update.
      //
      // The OWNER's `bookmarkedIds` matters as much as the active one now that
      // the field is projected per slice: starring a message in a background
      // pane used to update only the focused slice, so focusing the owner
      // re-projected its stale set and the star vanished — while the metadata
      // and Dexie both said starred, so the next click cleared a flag the UI
      // believed it was setting. The starred set stays a union across open
      // panes (a background pane's renderer reads the focused projection, and
      // narrowing it here would blank its stars).
      const withMessage = patchSliceState(s, owner.sessionId, { messages, bookmarkedIds })
      const afterMessage = { ...s, ...withMessage } as ChatState
      const withActive = { ...withMessage, ...patchActiveState(afterMessage, { bookmarkedIds }) }

      // …and every OTHER open pane. The starred set is a UNION across open
      // conversations, not per-conversation state, so it has to mean the same
      // thing in whichever slice a renderer happens to resolve to. Patching
      // only the owner and the active one left a third open conversation
      // stale: focusing it re-projected a set without the id and the star
      // vanished again, while Dexie and the metadata both said starred.
      const sessions = { ...(withActive.sessions ?? s.sessions) }
      for (const [id, slice] of Object.entries(sessions)) {
        if (slice.bookmarkedIds !== bookmarkedIds) sessions[id] = { ...slice, bookmarkedIds }
      }
      return { ...withActive, sessions }
    }),
  setWebSearchOnForNextSend: (v, sessionId) =>
    set((s) => patchComposerState(s, sessionId, { webSearchOnForNextSend: v })),
  setEphemeralSkillIds: (ids, sessionId) =>
    set((s) => patchComposerState(s, sessionId, { ephemeralSkillIds: ids })),
  toggleEphemeralSkill: (id, sessionId) =>
    set((s) => {
      const current = composerSlice(s, sessionId).ephemeralSkillIds
      return patchComposerState(s, sessionId, {
        ephemeralSkillIds: current.includes(id)
          ? current.filter((x) => x !== id)
          : [...current, id],
      })
    }),
  clearEphemeralSkillIds: (sessionId) =>
    set((s) => patchComposerState(s, sessionId, { ephemeralSkillIds: [] })),
  removeEphemeralSkillIds: (ids) =>
    set((s) => {
      if (ids.length === 0) return s
      const drop = new Set(ids)
      const nextTop = s.ephemeralSkillIds.filter((id) => !drop.has(id))
      let changed = nextTop.length !== s.ephemeralSkillIds.length
      let nextSessions = s.sessions
      for (const [sessionId, slice] of Object.entries(s.sessions)) {
        if (slice.ephemeralSkillIds.length === 0) continue
        const filtered = slice.ephemeralSkillIds.filter((id) => !drop.has(id))
        if (filtered.length !== slice.ephemeralSkillIds.length) {
          if (nextSessions === s.sessions) nextSessions = { ...s.sessions }
          nextSessions[sessionId] = { ...slice, ephemeralSkillIds: filtered }
          changed = true
        }
      }
      if (!changed) return s
      return {
        ...(nextTop.length !== s.ephemeralSkillIds.length ? { ephemeralSkillIds: nextTop } : {}),
        ...(nextSessions !== s.sessions ? { sessions: nextSessions } : {}),
      }
    }),
  setLastSend: (sessionId, entry) =>
    set((s) => {
      const slice = sliceForId(s, sessionId)
      const visible = selectVisibleMessages(slice.messages, slice.activeBranchByGroup)
      const nativeRequested = entry.options.claudeAgentSdk?.promptSuggestions === true
      return {
        ...patchSliceState(s, sessionId, {
          promptPrediction:
            nativeRequested && entry.options.turnId
              ? {
                  turnId: entry.options.turnId,
                  requestedAt: Date.now(),
                  userMessageId: visible.findLast((m) => m.role === "user")?.id ?? null,
                  text: null,
                  branchKey: JSON.stringify(slice.activeBranchByGroup),
                }
              : undefined,
        }),
        lastSendBySession: { ...s.lastSendBySession, [sessionId]: entry },
      }
    }),
  receiveSessionPromptPrediction: (sessionId, turnId, text) =>
    set((s) => {
      const slice = s.sessions[sessionId]
      const prediction = slice?.promptPrediction
      if (!slice || !prediction || prediction.turnId !== turnId) return s
      if (prediction.branchKey !== JSON.stringify(slice.activeBranchByGroup)) return s
      const visible = selectVisibleMessages(slice.messages, slice.activeBranchByGroup)
      const userMessageId = visible.findLast((m) => m.role === "user")?.id ?? null
      if (userMessageId !== prediction.userMessageId) return s
      const cleaned = text.trim()
      if (!cleaned || cleaned.length > 200 || prediction.text === cleaned) return s
      return patchSliceState(s, sessionId, {
        promptPrediction: {
          ...prediction,
          text: cleaned,
          contextKey: promptPredictionContextKey(visible),
        },
      })
    }),
  bumpLastSendAttempt: (sessionId) =>
    set((s) => {
      const cur = s.lastSendBySession[sessionId]
      if (!cur) return s
      return {
        lastSendBySession: {
          ...s.lastSendBySession,
          [sessionId]: { ...cur, attemptIndex: cur.attemptIndex + 1 },
        },
      }
    }),
  markLastSendCommitted: (sessionId) =>
    set((s) => {
      const cur = s.lastSendBySession[sessionId]
      if (!cur || cur.routingCommitted) return s
      return {
        lastSendBySession: {
          ...s.lastSendBySession,
          [sessionId]: { ...cur, routingCommitted: true },
        },
      }
    }),
  clearLastSend: (sessionId) =>
    set((s) => {
      if (!s.lastSendBySession[sessionId]) return s
      const next = { ...s.lastSendBySession }
      delete next[sessionId]
      return { lastSendBySession: next }
    }),
  setPendingArtifactEditTarget: (sessionId, target) =>
    set((s) => {
      if (target === null && !s.pendingArtifactEditTarget[sessionId]) return s
      const next = { ...s.pendingArtifactEditTarget }
      if (target === null) {
        delete next[sessionId]
      } else {
        next[sessionId] = target
      }
      return { pendingArtifactEditTarget: next }
    }),
  setActiveBranch: (branchGroupId, messageId) =>
    set((s) =>
      s.activeBranchByGroup[branchGroupId] === messageId
        ? s
        : patchActiveState(s, {
            activeBranchByGroup: { ...s.activeBranchByGroup, [branchGroupId]: messageId },
          })
    ),
  hydrateActiveBranches: (map) =>
    set((s) => patchActiveState(s, { activeBranchByGroup: { ...map } })),
  clear: () =>
    set((state) => {
      sessionLastVisited.clear()
      for (const sessionId of Object.keys(state.sessions))
        clearComputerUsePipSession(sessionId, true)
      return {
        activeSessionId: null,
        sessions: {},
        openSessionIds: [],
        paneIdsBySession: {},
        backgroundHolds: {},
        splitSessionId: null,
        messages: [],
        status: "idle",
        errorMessage: null,
        errorDiagnostic: null,
        pendingApprovals: [],
        permissionMode: null,
        referencedPaths: [],
        referencedWorkflowElements: [],
        citedRefs: [],
        contextSelections: [],
        carriedPreambles: [],
        pendingCommandOverrides: null,
        bookmarkedIds: [],
        webSearchOnForNextSend: false,
        ephemeralSkillIds: [],
        replyTo: null,
        lastSendBySession: {},
        pendingArtifactEditTarget: {},
        activeBranchByGroup: {},
        messagesLoading: false,
        messagesLoadError: null,
        messagesReloadNonce: 0,
      }
    }),
}))

/**
 * Ids of all open sessions currently in the `streaming` state. Drives the
 * concurrency cap and the tab-strip "streaming" dots.
 */
export function selectStreamingSessionIds(state: {
  sessions: Record<string, SessionChatSlice>
}): string[] {
  return Object.keys(state.sessions).filter((id) => state.sessions[id]?.status === "streaming")
}

/** Number of sessions currently streaming. */
export function selectStreamingCount(state: {
  sessions: Record<string, SessionChatSlice>
}): number {
  return selectStreamingSessionIds(state).length
}

/**
 * True when starting a *new* turn on `sessionId` would exceed the unified
 * execution ceiling. Delegates to the {@link getExecutionBroker} so the cap
 * reflects GLOBAL occupancy — every headless leg (scheduler / connector /
 * workflow / team) included — not just this renderer's streaming panels. A
 * session that already has an active leg is a continuation and never blocked
 * (the broker exempts it). The `state` arg is retained for call-site
 * compatibility but is no longer read.
 */
export function selectIsAtStreamCap(
  _state: { sessions: Record<string, SessionChatSlice> },
  sessionId: string
): boolean {
  return getExecutionBroker().isAtCapacity("ai-turn", sessionId)
}

const EMPTY_MESSAGES: UIMessage[] = []
const EMPTY_APPROVALS: PendingApproval[] = []
const EMPTY_BRANCH_SELECTION: Record<string, string> = {}

/** Invalidate native text when the selected thread changes after generation. */
export function promptPredictionContextKey(messages: readonly UIMessage[]): string {
  return JSON.stringify(
    messages.slice(-6).map((message) => [message.id, message.role, message.parts])
  )
}

/** Read a single session's slice (or a stable default when absent). */
export function useSessionMessages(sessionId: string | null): UIMessage[] {
  return useChatStore((s) =>
    sessionId ? (s.sessions[sessionId]?.messages ?? EMPTY_MESSAGES) : EMPTY_MESSAGES
  )
}
/**
 * The session's messages projected to the visible thread — sibling variants
 * from regenerating a reply or editing a question collapse to the selected
 * one, and messages hanging off a hidden sibling go with it
 * ({@link selectVisibleMessages}). {@link useSessionMessages} is the raw
 * store; anything rendering the transcript wants this one.
 */
export function useSessionVisibleMessages(sessionId: string | null): UIMessage[] {
  const messages = useSessionMessages(sessionId)
  const activeBranchByGroup = useChatStore((s) =>
    sessionId
      ? (s.sessions[sessionId]?.activeBranchByGroup ?? EMPTY_BRANCH_SELECTION)
      : EMPTY_BRANCH_SELECTION
  )
  return useMemo(
    () => selectVisibleMessages(messages, activeBranchByGroup),
    [messages, activeBranchByGroup]
  )
}
export function useSessionStatus(sessionId: string | null): ChatStatus {
  return useChatStore((s) => (sessionId ? (s.sessions[sessionId]?.status ?? "idle") : "idle"))
}
export function useSessionErrorMessage(sessionId: string | null): string | null {
  return useChatStore((s) => (sessionId ? (s.sessions[sessionId]?.errorMessage ?? null) : null))
}
export function useSessionErrorDiagnostic(sessionId: string | null): CogniaDiagnostic | null {
  return useChatStore((s) => (sessionId ? (s.sessions[sessionId]?.errorDiagnostic ?? null) : null))
}
export function useSessionPendingApprovals(sessionId: string | null): PendingApproval[] {
  return useChatStore((s) =>
    sessionId ? (s.sessions[sessionId]?.pendingApprovals ?? EMPTY_APPROVALS) : EMPTY_APPROVALS
  )
}
export function useSessionHasMessages(sessionId: string | null): boolean {
  return useChatStore((s) => ((sessionId ? s.sessions[sessionId]?.messages.length : 0) ?? 0) > 0)
}
export function useSessionMessagesLoading(sessionId: string | null): boolean {
  return useChatStore((s) =>
    sessionId ? (s.sessions[sessionId]?.messagesLoading ?? false) : false
  )
}
export function useSessionMessagesLoadError(sessionId: string | null): string | null {
  return useChatStore((s) =>
    sessionId ? (s.sessions[sessionId]?.messagesLoadError ?? null) : null
  )
}
/**
 * Reactive cap check for a pane's composer (disable send + show notice).
 * Subscribes to the unified {@link getExecutionBroker} so the composer reacts to
 * global occupancy changes (incl. headless legs), not just this store's slices.
 */
export function useIsAtStreamCap(sessionId: string | null): boolean {
  const broker = getExecutionBroker()
  return useSyncExternalStore(
    broker.subscribe,
    () => (sessionId ? broker.isAtCapacity("ai-turn", sessionId) : false),
    () => false
  )
}

const EMPTY_STEER: SteerEntry[] = []

/** A session's pending steer messages (drives the run-status `btw` chip). */
export function useSessionSteerQueue(sessionId: string | null): SteerEntry[] {
  return useChatStore((s) =>
    sessionId ? (s.sessions[sessionId]?.steerQueue ?? EMPTY_STEER) : EMPTY_STEER
  )
}

/** The user message in `sessionId` whose turn is waiting for admission, if any. */
export function useSessionQueuedTurnMessageId(sessionId: string | null): string | null {
  return useChatStore((s) =>
    sessionId ? (s.sessions[sessionId]?.queuedTurnMessageId ?? null) : null
  )
}

/** A session's active-work clock (drives the run-status elapsed timer). */
export function useSessionRunTiming(sessionId: string | null): RunTiming {
  return useChatStore((s) =>
    sessionId ? (s.sessions[sessionId]?.runTiming ?? IDLE_TIMING) : IDLE_TIMING
  )
}

/** A session's monotonic run counter (the persisted RunRecord join key). */
export function useSessionRunId(sessionId: string | null): number {
  return useChatStore((s) => (sessionId ? (s.sessions[sessionId]?.runId ?? 0) : 0))
}

const EMPTY_TOOL_TIMESTAMPS: Record<string, { startedAt: number; endedAt?: number }> = {}

/** A session's per-tool timing map (drives the Run Panel's per-tool elapsed). */
export function useSessionToolTimestamps(
  sessionId: string | null
): Record<string, { startedAt: number; endedAt?: number }> {
  return useChatStore((s) =>
    sessionId
      ? (s.sessions[sessionId]?.toolTimestamps ?? EMPTY_TOOL_TIMESTAMPS)
      : EMPTY_TOOL_TIMESTAMPS
  )
}

// ── Composer draft reads ──────────────────────────────────────────────────
//
// The mirror image of `patchComposerState` / `composerSlice` on the write side.
// Every composer-draft ACTION takes an optional trailing session id so the
// unfocused split pane writes to its own conversation; without a matching read
// the pane then rendered the FOCUSED conversation's chips and toggles, so its
// own controls looked inert — clicking × on a reference chip removed it from a
// slice nobody was displaying, and Shift+Tab cycled from the other pane's mode
// and reached the model through `resolveSendOptions`.
//
// Same three-step resolution as the writer, so a control cannot read one slice
// and write another: the named session → the focused one → the bare projection
// (the pre-session ephemeral case, where the top-level fields ARE the state).

/**
 * The projected fields a composer read resolves to. Exported so the SEND path
 * — which reads through `getState()` rather than a hook — resolves the same
 * slice the chips display and the actions write.
 */
export function composerReadSlice(
  state: ChatState,
  sessionId: string | null | undefined
): Pick<ChatState, ProjectedField> {
  const id = sessionId ?? state.activeSessionId
  // `state` itself carries every projected field, so the projection case needs
  // no allocation. `EMPTY_PROJECTION` is the same stable empty the rest of the
  // store hands out for a slice that does not exist yet.
  if (id == null) return state
  return state.sessions[id] ?? (id === state.activeSessionId ? state : EMPTY_PROJECTION)
}

/** The permission mode of `sessionId`'s conversation. */
export function selectComposerPermissionMode(
  state: ChatState,
  sessionId: string | null | undefined
): PermissionMode | null {
  return composerReadSlice(state, sessionId).permissionMode
}
/** Chip-style citations recorded for `sessionId`'s next send. */
export function selectComposerCitedRefs(
  state: ChatState,
  sessionId: string | null | undefined
): ContextRef[] {
  return composerReadSlice(state, sessionId).citedRefs
}
/** The message `sessionId`'s next send answers, or `null`. */
export function selectComposerReplyTo(
  state: ChatState,
  sessionId: string | null | undefined
): MessageReplyTo | null {
  return composerReadSlice(state, sessionId).replyTo
}
/** Staged context selections for `sessionId`'s conversation. */
export function selectComposerContextSelections(
  state: ChatState,
  sessionId: string | null | undefined
): ContextSelectionRef[] {
  return composerReadSlice(state, sessionId).contextSelections
}
/** Envelopes carried over from a put-back message for `sessionId`'s next send. */
export function selectComposerCarriedPreambles(
  state: ChatState,
  sessionId: string | null | undefined
): CarriedPromptPreamble[] {
  return composerReadSlice(state, sessionId).carriedPreambles
}
/** Per-send web-search toggle for `sessionId`'s conversation. */
export function selectComposerWebSearchOn(
  state: ChatState,
  sessionId: string | null | undefined
): boolean {
  return composerReadSlice(state, sessionId).webSearchOnForNextSend
}
/** Ephemeral skill attachments for `sessionId`'s conversation. */
export function selectComposerEphemeralSkillIds(
  state: ChatState,
  sessionId: string | null | undefined
): string[] {
  return composerReadSlice(state, sessionId).ephemeralSkillIds
}
/** Queued slash-command overrides for `sessionId`'s conversation. */
export function selectComposerPendingCommandOverrides(
  state: ChatState,
  sessionId: string | null | undefined
): PendingCommandOverrides | null {
  return composerReadSlice(state, sessionId).pendingCommandOverrides
}

/** The permission mode of the conversation this composer belongs to. */
export function useComposerPermissionMode(
  sessionId: string | null | undefined
): PermissionMode | null {
  return useChatStore((s) => selectComposerPermissionMode(s, sessionId))
}
/** Staged `@` file/dir references for this composer's conversation. */
export function useComposerReferencedPaths(sessionId: string | null | undefined): FileReference[] {
  return useChatStore((s) => composerReadSlice(s, sessionId).referencedPaths)
}
/** The reply target chip for this composer's conversation. */
export function useComposerReplyTo(sessionId: string | null | undefined): MessageReplyTo | null {
  return useChatStore((s) => selectComposerReplyTo(s, sessionId))
}
/** Staged workflow element chips for this composer's conversation. */
export function useComposerReferencedWorkflowElements(
  sessionId: string | null | undefined
): WorkflowElementRef[] {
  return useChatStore((s) => composerReadSlice(s, sessionId).referencedWorkflowElements)
}
/** Staged context selections for this composer's conversation. */
export function useComposerContextSelections(
  sessionId: string | null | undefined
): ContextSelectionRef[] {
  return useChatStore((s) => selectComposerContextSelections(s, sessionId))
}
/** Carried-over context envelopes for this composer's conversation. */
export function useComposerCarriedPreambles(
  sessionId: string | null | undefined
): CarriedPromptPreamble[] {
  return useChatStore((s) => selectComposerCarriedPreambles(s, sessionId))
}
/** Per-send web-search toggle for this composer's conversation. */
export function useComposerWebSearchOn(sessionId: string | null | undefined): boolean {
  return useChatStore((s) => selectComposerWebSearchOn(s, sessionId))
}
/** Ephemeral skill attachments for this composer's conversation. */
export function useComposerEphemeralSkillIds(sessionId: string | null | undefined): string[] {
  return useChatStore((s) => selectComposerEphemeralSkillIds(s, sessionId))
}

/**
 * Filter messages down to the currently-visible thread: one sibling per
 * branch group, and only what hangs off the shown siblings. The rules live in
 * `lib/chat/branch-visibility.ts`, which the Host's transcript projection
 * applies to stored rows too.
 */
export function selectVisibleMessages(
  messages: UIMessage[],
  activeBranchByGroup: Record<string, string>
): UIMessage[] {
  return visibleThread(messages, activeBranchByGroup)
}

/**
 * Collect all messages in `messages` that belong to `branchGroupId`, sorted
 * by `branchIndex` ascending. Used by the branch navigator to enumerate
 * prev/next siblings.
 */
export function selectBranchSiblings(messages: UIMessage[], branchGroupId: string): UIMessage[] {
  const matches = messages.filter(
    (m) => (m.metadata as { branchGroupId?: string } | undefined)?.branchGroupId === branchGroupId
  )
  return [...matches].sort((a, b) => {
    const ai = (a.metadata as { branchIndex?: number } | undefined)?.branchIndex ?? 0
    const bi = (b.metadata as { branchIndex?: number } | undefined)?.branchIndex ?? 0
    return ai - bi
  })
}
