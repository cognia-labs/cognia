/**
 * Writes finished voice turns into the chat history.
 *
 * A voice session that leaves no trace is a session the user cannot search,
 * resume in text, or share. But it is also the one place where writing *too*
 * much does damage, so these rules are enforced here rather than left to the
 * caller:
 *
 * - **Final turns only.** `assistantDraft` is a partial transcript that changes
 *   on every delta; persisting it would write a message per audio frame.
 *
 * - **No audio.** Only transcripts are stored. Audio bytes are large, are not
 *   searchable, and were never something the user agreed to keep.
 *
 * - **No workflow fan-out.** Each turn is stamped `triggerWorkflows: false`, so
 *   `lib/db/messages.ts` does not fire `trigger.chat.message` for speech that
 *   never went through the send path. The flag has to be on the FIRST write —
 *   metadata added later cannot retract a dispatch that already happened.
 *
 * - **Delta writes only.** A voice call does not own the session's transcript:
 *   the user can type, a connector can deliver, an agent turn can land while it
 *   runs. Turns are upserted through `commitMessageDelta`, never by reading the
 *   whole history and replacing it — a snapshot read before the write queue
 *   would delete any ordinary message committed in between.
 *
 * - **Account & deletion fences.** Every persister binds to the active account
 *   database partition + epoch captured at call start, refuses to write into a
 *   permanently deleted session, and never resurrects a deleted voice message.
 *
 * - **Monotonic snapshots.** Incoming turns and tool records are ingested
 *   synchronously and never rolled back by a stale retry/flush snapshot.
 *
 * Tool calls ride along as `dynamic-tool` parts on the assistant message.
 * `UIMessage["role"]` has no `"tool"` member, so a tool turn is not its own row.
 */

import type { UIMessage } from "ai"
import type { ChatSession } from "@cognia/agent-config-types"
import {
  mergePersonalMarks,
  type PersonalMarkV1,
} from "@cognia/plugin-contract/types/execution/acting-identity"

import { subscribeChatLifecycleEvents } from "@/lib/chat/lifecycle-events"
import {
  captureDatabaseScope,
  onActiveDatabaseChange,
  type DatabaseScopeSnapshot,
} from "@/lib/db/schema"

import { startCallChat, type NewCallChat } from "./new-chat"
import type { LiveVoiceTurn } from "./reducer"
import type { RealtimeToolRecord } from "./tool-runtime"
import type { LiveVoiceMessageMetadata, PreparedRealtimeSession } from "./types"

/** Identifies the provider/model/region a turn was spoken to. */
export type LiveVoiceTurnProvenance = Pick<
  PreparedRealtimeSession,
  "provider" | "modelOrResource" | "region"
>

export interface LiveVoiceTurnsToMessagesOptions {
  /**
   * Identifies one voice call. Turn ids are only unique within a call — two
   * calls in the same chat both start their Gemini item counters at zero — so
   * the row id carries the call as well.
   */
  callId: string
  turns: readonly LiveVoiceTurn[]
  toolRecords?: readonly RealtimeToolRecord[]
  provenance: LiveVoiceTurnProvenance
  /** Wall clock floor for the first turn; later turns are strictly increasing. */
  startedAt: number
  /** @internal Stable session-relative offsets reserved by direct callers. */
  createdAtOffsets?: readonly number[]
  /** @internal Exact wall-clock timestamps per turn id reserved by the incremental writer. */
  createdAtByTurnId?: ReadonlyMap<string, number>
  /** @internal Stable offset for the aggregate tool lifecycle message. */
  toolCreatedAtOffset?: number
  /** @internal Exact wall-clock timestamp for the aggregate tool lifecycle message. */
  toolCreatedAt?: number
  /**
   * Personal visibility marks inherited from the session history consumed by
   * this voice run, so derived voice rows respect anonymous/public share gates.
   */
  inheritedPersonalMarks?: readonly PersonalMarkV1[]
}

/**
 * Message ids are derived from the call and the turn id so re-persisting a
 * revised turn updates its row rather than duplicating it, while a later call
 * (or a reconnect, whose turn ids are connection-scoped) never overwrites an
 * earlier one.
 */
export function liveVoiceMessageId(sessionId: string, callId: string, turnId: string): string {
  return `voice:${sessionId}:${callId}:${turnId}`
}

/** Row id of a call's aggregate tool lifecycle message. */
export function liveVoiceToolMessageId(sessionId: string, callId: string): string {
  return liveVoiceMessageId(sessionId, callId, "tools")
}

/**
 * What a call that brought nothing about says. Fixed sentences, because the
 * `errorText` of a part is transcript data, like any tool's own error output.
 */
const NOTHING_CAME_OF_IT: Record<Exclude<RealtimeToolRecord["status"], "completed">, string> = {
  rejected: "Not run: it was not allowed.",
  failed: "The tool failed.",
  cancelled: "Cancelled before the tool returned.",
}

/**
 * How the history shows a tool call. That a tool returned is one thing and that
 * the work was done is another, so only the latter may look done.
 *
 * Deliberately omit provider arguments and result bodies. The history records
 * lifecycle and timing without creating a new sensitive-data sink.
 */
function toolPartOf({ callId, name, status, effect, durationMs }: RealtimeToolRecord) {
  const part = { type: "dynamic-tool", toolCallId: callId, toolName: name, input: {} }
  const errorText =
    status !== "completed"
      ? NOTHING_CAME_OF_IT[status]
      : effect && !effect.done
        ? `The tool returned, but nothing was done: ${effect.what.replaceAll("-", " ")}.`
        : undefined
  if (errorText) return { ...part, state: "output-error", errorText }
  return {
    ...part,
    state: "output-available",
    output: {
      status: "returned",
      ...(effect ? { done: effect.what } : {}),
      ...(effect?.task ? { task: effect.task } : {}),
      durationMs,
    },
  }
}

function metadataFor(
  sessionId: string,
  provenance: LiveVoiceTurnProvenance,
  createdAt: number,
  personalMarks?: readonly PersonalMarkV1[]
): LiveVoiceMessageMetadata & {
  sessionId: string
  createdAt: number
  personalMarks?: PersonalMarkV1[]
} {
  const mergedMarks = personalMarks?.length ? mergePersonalMarks(personalMarks) : undefined
  return {
    provider: provenance.provider,
    modelOrResource: provenance.modelOrResource,
    region: provenance.region,
    modality: "audio",
    final: true,
    triggerWorkflows: false,
    ...(mergedMarks?.length ? { personalMarks: mergedMarks } : {}),
    // Hoisted keys — `persistMessages` / `commitMessageDelta` read and strip these.
    sessionId,
    createdAt,
  }
}

/**
 * Project finished turns onto `UIMessage`s ready for `persistMessages`.
 *
 * Turns with no text survive nowhere: an empty transcript is what a turn looks
 * like when the provider heard only silence.
 */
export function liveVoiceTurnsToMessages(
  sessionId: string,
  options: LiveVoiceTurnsToMessagesOptions
): UIMessage[] {
  const messages: UIMessage[] = []
  const inheritedMarks = options.inheritedPersonalMarks

  options.turns.forEach((turn, index) => {
    const text = turn.text?.trim()
    if (!text) return
    // Ordering has to be stable and strictly increasing: `listMessages` sorts
    // by createdAt, and a whole voice session may land within the same millisecond.
    const createdAt =
      options.createdAtByTurnId?.get(turn.id) ??
      options.startedAt + (options.createdAtOffsets?.[index] ?? index)

    messages.push({
      id: liveVoiceMessageId(sessionId, options.callId, turn.id),
      role: turn.role,
      parts: [{ type: "text", text }],
      metadata: metadataFor(sessionId, options.provenance, createdAt, inheritedMarks),
    } as UIMessage)
  })

  if (options.toolRecords?.length) {
    const toolCreatedAt =
      options.toolCreatedAt ??
      options.startedAt + (options.toolCreatedAtOffset ?? options.turns.length)
    messages.push({
      id: liveVoiceToolMessageId(sessionId, options.callId),
      role: "assistant",
      parts: options.toolRecords.map(toolPartOf),
      metadata: metadataFor(sessionId, options.provenance, toolCreatedAt, inheritedMarks),
    } as UIMessage)
  }

  return messages
}

export interface CommitVoiceUpsertsOptions {
  scope?: DatabaseScopeSnapshot
  updateOnlyIds?: readonly string[]
}

export interface PersistLiveVoiceTurnsOptions extends LiveVoiceTurnsToMessagesOptions {
  sessionId: string
  /** Account database partition + epoch bound to this call. */
  scope?: DatabaseScopeSnapshot
  /**
   * Message IDs previously persisted by this call: if missing from Dexie when a
   * revision arrives, the row was deleted and must not be resurrected.
   */
  updateOnlyIds?: readonly string[]
  /**
   * Seam for tests. Defaults to `commitMessageDelta` (upserts only, requiring
   * the session to exist and refusing to resurrect deleted rows) followed by
   * the session's last-message stamp.
   */
  commit?: (
    sessionId: string,
    upserts: UIMessage[],
    options?: CommitVoiceUpsertsOptions
  ) => Promise<void | readonly UIMessage[]>
}

async function commitVoiceUpserts(
  sessionId: string,
  upserts: UIMessage[],
  options?: CommitVoiceUpsertsOptions
): Promise<{ written: UIMessage[]; sessionMissing: boolean }> {
  const scope = options?.scope
  if (scope && !scope.isActive()) return { written: [], sessionMissing: false }
  const [{ commitMessageDelta, stampSessionLastMessage }, { getDb }] = await Promise.all([
    import("@/lib/db/messages"),
    import("@/lib/db/schema"),
  ])
  if (scope && !scope.isActive()) return { written: [], sessionMissing: false }
  const db = getDb()
  if (scope && !scope.isActive()) return { written: [], sessionMissing: false }

  const sessionBefore = await db.sessions.get(sessionId)
  if (scope && !scope.isActive()) return { written: [], sessionMissing: false }
  if (!sessionBefore) return { written: [], sessionMissing: true }

  const updateOnlyIds = options?.updateOnlyIds
  await commitMessageDelta(sessionId, {
    upserts,
    requireSession: true,
    ...(updateOnlyIds?.length ? { updateOnlyIds } : {}),
    ...(scope ? { scope } : {}),
  })
  if (scope && !scope.isActive()) return { written: [], sessionMissing: false }

  const sessionAfter = await db.sessions.get(sessionId)
  if (scope && !scope.isActive()) return { written: [], sessionMissing: false }
  if (!sessionAfter) return { written: [], sessionMissing: true }

  // Confirm which rows actually exist after the atomic write: a row skipped by
  // `requireSession` or `updateOnlyIds` must not stamp the sidebar preview or
  // be re-inserted into the live chat store.
  const survivingRows = await db.messages.bulkGet(upserts.map((message) => message.id))
  if (scope && !scope.isActive()) return { written: [], sessionMissing: false }
  const survivingIds = new Set(
    survivingRows.filter((row): row is NonNullable<typeof row> => Boolean(row)).map((row) => row.id)
  )
  const written = upserts.filter((message) => survivingIds.has(message.id))

  // The sidebar and Inbox read the denormalized preview; a delta write does not
  // refresh it. The stamp only moves forward, so an older revised turn cannot
  // replace a newer preview.
  let newest: UIMessage | undefined
  let newestAt = Number.NEGATIVE_INFINITY
  for (const message of written) {
    // The tool lifecycle row has no text to preview.
    if (!message.parts.some((part) => part.type === "text")) continue
    const createdAt = (message.metadata as { createdAt?: unknown } | undefined)?.createdAt
    if (typeof createdAt === "number" && createdAt >= newestAt) {
      newest = message
      newestAt = createdAt
    }
  }
  if (newest) {
    await stampSessionLastMessage(
      sessionId,
      {
        parts: newest.parts as Parameters<typeof stampSessionLastMessage>[1]["parts"],
        createdAt: newestAt,
      },
      scope ? { scope } : undefined
    )
  }
  return { written, sessionMissing: false }
}

/**
 * Upsert this call's finished voice turns into its chat history.
 *
 * Returns the exact projected voice records written by the successful
 * transaction. A session where nothing was said writes nothing at all.
 */
export async function persistLiveVoiceTurns(
  options: PersistLiveVoiceTurnsOptions
): Promise<UIMessage[]> {
  if (options.scope && !options.scope.isActive()) return []
  const voiceMessages = liveVoiceTurnsToMessages(options.sessionId, options)
  if (voiceMessages.length === 0) return []

  if (options.commit) {
    const result =
      options.scope || options.updateOnlyIds?.length
        ? await options.commit(options.sessionId, voiceMessages, {
            scope: options.scope,
            updateOnlyIds: options.updateOnlyIds,
          })
        : await options.commit(options.sessionId, voiceMessages)
    return result ? [...result] : voiceMessages
  }

  const { written } = await commitVoiceUpserts(options.sessionId, voiceMessages, {
    scope: options.scope,
    updateOnlyIds: options.updateOnlyIds,
  })
  return written
}

export type LiveVoicePersisterInvalidationReason = "database-scope-changed" | "session-deleted"

export type LiveVoiceTurnPersisterOptions = Omit<
  PersistLiveVoiceTurnsOptions,
  | "turns"
  | "toolRecords"
  | "createdAtOffsets"
  | "createdAtByTurnId"
  | "toolCreatedAtOffset"
  | "toolCreatedAt"
  | "updateOnlyIds"
> & {
  /** Wall clock used to stamp newly observed turns (defaults to `Date.now`). */
  now?: () => number
  /** Runs only after Dexie accepted the projected records. */
  onPersisted?: (messages: readonly UIMessage[]) => void
  /** Runs if account switch/lock or permanent session deletion invalidates this writer. */
  onInvalidated?: (reason: LiveVoicePersisterInvalidationReason) => void
}

function toolSignatureOf(records: readonly RealtimeToolRecord[]): string {
  return JSON.stringify(
    records.map(({ callId, status, durationMs }) => [callId, status, durationMs])
  )
}

/**
 * Serial, incremental writer for finalized turns in one live call.
 *
 * Revision-aware and monotonic:
 * - A provider can revise a turn it already reported under the same id (Gemini
 *   grows one input transcription item as the user keeps talking), so a turn is
 *   written again whenever its text advances.
 * - Incoming turns and tool records are merged synchronously at call time, so a
 *   delayed `flush()` or retry with an older snapshot can never roll back newer
 *   transcripts or drop cancelled tool records.
 * - Duplicate calls for an in-flight write share that write's promise rather
 *   than swallowing rejections, so unsaved notices stay accurate.
 * - Bound to the account DB scope & session lifecycle active at call start:
 *   account switches, locks, permanent session deletes, and single-message
 *   deletes cannot leak or resurrect rows.
 */
export class LiveVoiceTurnPersister {
  private readonly scope: DatabaseScopeSnapshot
  private readonly now: () => number
  /** Latest desired state per turn id, in observation order. */
  private readonly desiredTurns = new Map<string, LiveVoiceTurn>()
  private readonly desiredTurnOrder: string[] = []
  /** Previous texts already superseded per turn id (blocks stale snapshot rollback). */
  private readonly supersededTexts = new Map<string, Set<string>>()
  /** Latest desired tool records by callId, merged monotonically. */
  private readonly desiredTools = new Map<string, RealtimeToolRecord>()
  private readonly desiredToolOrder: string[] = []
  /** Text last committed per turn id. */
  private readonly persistedText = new Map<string, string>()
  /** Message ids that have already been written at least once to Dexie. */
  private readonly previouslyPersistedMessageIds = new Set<string>()
  private persistedToolSignature = toolSignatureOf([])
  /** Message ids explicitly deleted (via lifecycle event or missing on revision). */
  private readonly deletedMessageIds = new Set<string>()
  /** Wall-clock `createdAt` reserved once per turn id. */
  private readonly turnCreatedAtById = new Map<string, number>()
  private toolCreatedAt: number | undefined
  private lastAssignedCreatedAt: number
  private dirtyVersion = 0
  private drainStartedAtVersion = -1
  private inFlightDrain: Promise<void> | null = null
  private followUpDrain: Promise<void> | null = null
  private invalidated = false
  private unsubscribeLifecycle: (() => void) | null = null
  private unsubscribeDbChange: (() => void) | null = null

  constructor(private readonly options: LiveVoiceTurnPersisterOptions) {
    this.scope = options.scope ?? captureDatabaseScope()
    this.now = options.now ?? Date.now
    this.lastAssignedCreatedAt = options.startedAt - 1

    this.unsubscribeDbChange = onActiveDatabaseChange(() => {
      if (!this.scope.isActive()) {
        this.invalidate("database-scope-changed")
      }
    })
    this.unsubscribeLifecycle = subscribeChatLifecycleEvents((event) => {
      if (this.invalidated || !this.scope.isActive()) return
      if (event.type === "session-deleted") {
        if (event.sessionId === this.options.sessionId) {
          this.invalidate("session-deleted")
        }
        return
      }
      if (event.type === "session-cleared") {
        if (event.sessionId !== this.options.sessionId) return
        for (const turnId of this.desiredTurns.keys()) {
          this.deletedMessageIds.add(
            liveVoiceMessageId(this.options.sessionId, this.options.callId, turnId)
          )
        }
        for (const turnId of this.persistedText.keys()) {
          this.deletedMessageIds.add(
            liveVoiceMessageId(this.options.sessionId, this.options.callId, turnId)
          )
        }
        this.deletedMessageIds.add(
          liveVoiceToolMessageId(this.options.sessionId, this.options.callId)
        )
        this.desiredTurns.clear()
        this.desiredTools.clear()
        return
      }
      if (event.type === "message-deleted") {
        if (event.sessionId !== this.options.sessionId) return
        this.deletedMessageIds.add(event.messageId)
        for (const turnId of this.desiredTurns.keys()) {
          if (
            liveVoiceMessageId(this.options.sessionId, this.options.callId, turnId) ===
            event.messageId
          ) {
            this.desiredTurns.delete(turnId)
            break
          }
        }
        if (
          liveVoiceToolMessageId(this.options.sessionId, this.options.callId) === event.messageId
        ) {
          this.desiredTools.clear()
        }
      }
    })
  }

  /** Whether any ingested turn or tool record has not yet been durably written. */
  get hasUnsavedChanges(): boolean {
    if (this.invalidated || !this.scope.isActive()) return false
    return this.collectDirtyBatch().hasWork
  }

  /** Whether this persister was invalidated by account switch/lock or session deletion. */
  get isInvalidated(): boolean {
    return this.invalidated || !this.scope.isActive()
  }

  /** Release lifecycle and database-change listeners once the call is fully archived. */
  dispose(): void {
    this.unsubscribeLifecycle?.()
    this.unsubscribeLifecycle = null
    this.unsubscribeDbChange?.()
    this.unsubscribeDbChange = null
  }

  append(
    turns: readonly LiveVoiceTurn[],
    toolRecords: readonly RealtimeToolRecord[] = []
  ): Promise<void> {
    if (this.isInvalidated) {
      if (!this.invalidated && !this.scope.isActive()) {
        this.invalidate("database-scope-changed")
      }
      return Promise.resolve()
    }

    this.ingest(turns, toolRecords)
    if (!this.collectDirtyBatch().hasWork) {
      return this.inFlightDrain ?? Promise.resolve()
    }

    if (this.inFlightDrain) {
      // Exact same unsaved snapshot is already being written: share its promise
      // so a failing write rejects every caller waiting on that snapshot.
      if (this.drainStartedAtVersion === this.dirtyVersion) {
        return this.inFlightDrain
      }
      // Newer mutations arrived while an earlier write is in flight: schedule
      // one coalesced follow-up drain after the in-flight write settles.
      if (!this.followUpDrain) {
        const scheduled = this.inFlightDrain
          .catch(() => undefined)
          .then(() => {
            if (this.followUpDrain === scheduled) this.followUpDrain = null
            if (this.isInvalidated) return
            if (!this.collectDirtyBatch().hasWork) return
            return this.startDrain()
          })
        this.followUpDrain = scheduled
      }
      return this.followUpDrain
    }

    return this.startDrain()
  }

  flush(
    turns: readonly LiveVoiceTurn[] = [],
    toolRecords: readonly RealtimeToolRecord[] = []
  ): Promise<void> {
    if (this.isInvalidated) {
      if (!this.invalidated && !this.scope.isActive()) {
        this.invalidate("database-scope-changed")
      }
      return Promise.resolve()
    }

    // Ingest synchronously so a flush called before a newer append can never
    // apply its snapshot *after* the newer append once the previous write lands.
    this.ingest(turns, toolRecords)

    const run = async (): Promise<void> => {
      if (this.inFlightDrain) {
        if (this.drainStartedAtVersion === this.dirtyVersion) {
          await this.inFlightDrain
        } else {
          await this.inFlightDrain.catch(() => undefined)
        }
      }
      if (this.followUpDrain) {
        await this.followUpDrain
      }
      if (this.isInvalidated) return
      if (this.collectDirtyBatch().hasWork) {
        await this.startDrain()
      }
    }

    return run()
  }

  private invalidate(reason: LiveVoicePersisterInvalidationReason): void {
    if (this.invalidated) return
    this.invalidated = true
    this.dispose()
    this.options.onInvalidated?.(reason)
  }

  private allocateCreatedAt(): number {
    const next = Math.max(this.options.startedAt, this.now(), this.lastAssignedCreatedAt + 1)
    this.lastAssignedCreatedAt = next
    return next
  }

  private ingest(
    turns: readonly LiveVoiceTurn[],
    toolRecords: readonly RealtimeToolRecord[]
  ): void {
    let changed = false

    for (const turn of turns) {
      if (!turn.text?.trim()) continue
      const messageId = liveVoiceMessageId(this.options.sessionId, this.options.callId, turn.id)
      if (this.deletedMessageIds.has(messageId)) continue

      if (!this.turnCreatedAtById.has(turn.id)) {
        this.turnCreatedAtById.set(turn.id, this.allocateCreatedAt())
      }

      const existing = this.desiredTurns.get(turn.id)
      if (!existing) {
        this.desiredTurns.set(turn.id, { ...turn })
        this.desiredTurnOrder.push(turn.id)
        changed = true
      } else if (existing.text !== turn.text) {
        // Never allow a stale retry/flush snapshot to revert a turn back to an
        // earlier revision that was already superseded.
        if (this.supersededTexts.get(turn.id)?.has(turn.text)) continue
        let superseded = this.supersededTexts.get(turn.id)
        if (!superseded) {
          superseded = new Set()
          this.supersededTexts.set(turn.id, superseded)
        }
        superseded.add(existing.text)
        this.desiredTurns.set(turn.id, { ...turn })
        changed = true
      }
    }

    const toolMessageId = liveVoiceToolMessageId(this.options.sessionId, this.options.callId)
    if (toolRecords.length > 0 && !this.deletedMessageIds.has(toolMessageId)) {
      for (const record of toolRecords) {
        const existing = this.desiredTools.get(record.callId)
        if (!existing) {
          this.desiredTools.set(record.callId, { ...record })
          this.desiredToolOrder.push(record.callId)
          this.toolCreatedAt ??= this.allocateCreatedAt()
          changed = true
        } else if (existing.status !== record.status || existing.durationMs !== record.durationMs) {
          // A cancelled or completed call must not regress to an older snapshot
          // with a shorter duration from before settlement.
          if (
            existing.status === "cancelled" &&
            record.status !== "cancelled" &&
            record.durationMs < existing.durationMs
          ) {
            continue
          }
          this.desiredTools.set(record.callId, { ...record })
          changed = true
        }
      }
    }

    if (changed) {
      this.dirtyVersion += 1
    }
  }

  private collectDirtyBatch(): {
    turns: LiveVoiceTurn[]
    toolRecords: RealtimeToolRecord[] | undefined
    toolSignature: string | undefined
    updateOnlyIds: string[]
    hasWork: boolean
  } {
    const turns: LiveVoiceTurn[] = []
    const updateOnlyIds: string[] = []

    for (const turnId of this.desiredTurnOrder) {
      const turn = this.desiredTurns.get(turnId)
      if (!turn) continue
      const messageId = liveVoiceMessageId(this.options.sessionId, this.options.callId, turnId)
      if (this.deletedMessageIds.has(messageId)) continue
      if (this.persistedText.get(turnId) === turn.text) continue
      turns.push({ ...turn })
      if (this.previouslyPersistedMessageIds.has(messageId)) {
        updateOnlyIds.push(messageId)
      }
    }

    const toolMessageId = liveVoiceToolMessageId(this.options.sessionId, this.options.callId)
    const currentTools = this.deletedMessageIds.has(toolMessageId)
      ? []
      : this.desiredToolOrder
          .map((callId) => this.desiredTools.get(callId))
          .filter((record): record is RealtimeToolRecord => Boolean(record))
          .map((record) => ({ ...record }))
    const currentToolSignature = toolSignatureOf(currentTools)
    const toolsChanged =
      currentTools.length > 0 && currentToolSignature !== this.persistedToolSignature
    if (toolsChanged && this.previouslyPersistedMessageIds.has(toolMessageId)) {
      updateOnlyIds.push(toolMessageId)
    }

    return {
      turns,
      toolRecords: toolsChanged ? currentTools : undefined,
      toolSignature: toolsChanged ? currentToolSignature : undefined,
      updateOnlyIds,
      hasWork: turns.length > 0 || toolsChanged,
    }
  }

  private startDrain(): Promise<void> {
    if (this.isInvalidated) return Promise.resolve()
    const batch = this.collectDirtyBatch()
    if (!batch.hasWork) return Promise.resolve()

    const startedVersion = this.dirtyVersion
    this.drainStartedAtVersion = startedVersion

    const operation = (async () => {
      if (this.isInvalidated) return
      const persistOpts: PersistLiveVoiceTurnsOptions = {
        ...this.options,
        scope: this.scope,
        turns: batch.turns,
        createdAtByTurnId: this.turnCreatedAtById,
        ...(batch.toolRecords ? { toolRecords: batch.toolRecords } : {}),
        ...(batch.toolRecords ? { toolCreatedAt: this.toolCreatedAt } : {}),
        ...(batch.updateOnlyIds.length > 0 ? { updateOnlyIds: batch.updateOnlyIds } : {}),
      }
      let written: UIMessage[]
      if (persistOpts.commit) {
        written = await persistLiveVoiceTurns(persistOpts)
      } else {
        const voiceMessages = liveVoiceTurnsToMessages(persistOpts.sessionId, persistOpts)
        if (voiceMessages.length === 0) {
          written = []
        } else {
          const outcome = await commitVoiceUpserts(persistOpts.sessionId, voiceMessages, {
            scope: this.scope,
            updateOnlyIds: batch.updateOnlyIds,
          })
          if (outcome.sessionMissing) {
            this.invalidate("session-deleted")
            return
          }
          written = outcome.written
        }
      }
      if (this.isInvalidated) return

      const writtenIds = new Set(written.map((message) => message.id))
      for (const turn of batch.turns) {
        const messageId = liveVoiceMessageId(this.options.sessionId, this.options.callId, turn.id)
        if (writtenIds.has(messageId)) {
          this.persistedText.set(turn.id, turn.text)
          this.previouslyPersistedMessageIds.add(messageId)
        } else if (this.previouslyPersistedMessageIds.has(messageId)) {
          // Previously persisted row was absent in Dexie -> deleted externally.
          this.deletedMessageIds.add(messageId)
          this.desiredTurns.delete(turn.id)
        }
      }
      if (batch.toolSignature !== undefined) {
        const toolMessageId = liveVoiceToolMessageId(this.options.sessionId, this.options.callId)
        if (writtenIds.has(toolMessageId)) {
          this.persistedToolSignature = batch.toolSignature
          this.previouslyPersistedMessageIds.add(toolMessageId)
        } else if (this.previouslyPersistedMessageIds.has(toolMessageId)) {
          this.deletedMessageIds.add(toolMessageId)
          this.desiredTools.clear()
        }
      }

      if (written.length > 0) {
        this.options.onPersisted?.(written)
      }
    })()

    this.inFlightDrain = operation
    void operation.then(
      () => {
        if (this.inFlightDrain === operation) {
          this.inFlightDrain = null
          this.drainStartedAtVersion = -1
        }
      },
      () => {
        if (this.inFlightDrain === operation) {
          this.inFlightDrain = null
          this.drainStartedAtVersion = -1
        }
      }
    )

    return operation
  }
}

export function createLiveVoiceTurnPersister(
  options: LiveVoiceTurnPersisterOptions
): LiveVoiceTurnPersister {
  return new LiveVoiceTurnPersister(options)
}

export interface OpenChatForLiveVoiceCallOptions {
  callId: string
  provenance: LiveVoiceTurnProvenance
  startedAt: number
  /** What was said so far. The chat is named after the user's first words. */
  turns: readonly LiveVoiceTurn[]
  /** What the welcome was set to when the call was asked for. */
  newChat: NewCallChat
  scope?: DatabaseScopeSnapshot
  onPersisted?: (sessionId: string, messages: readonly UIMessage[]) => void
  onInvalidated?: () => void
}

/**
 * Make the chat of a call that started from a blank one, in the database the
 * call began in. `null` when that account is no longer the active one.
 */
export async function openChatForLiveVoiceCall(
  options: OpenChatForLiveVoiceCallOptions
): Promise<{ sessionId: string; persister: LiveVoiceTurnPersister } | null> {
  const scope = options.scope ?? captureDatabaseScope()
  const gone = () => {
    try {
      scope.assertActive()
      return false
    } catch {
      return true
    }
  }
  if (gone()) return null

  const firstUserText = options.turns
    .find((turn) => turn.role === "user" && turn.text?.trim())
    ?.text.trim()
  let session: ChatSession
  try {
    session = await startCallChat(options.newChat, {
      ...(firstUserText ? { title: firstUserText.slice(0, 60) } : {}),
      scope,
    })
  } catch (error) {
    if (gone()) return null
    throw error
  }
  return {
    sessionId: session.id,
    persister: createLiveVoiceTurnPersister({
      sessionId: session.id,
      callId: options.callId,
      provenance: options.provenance,
      startedAt: options.startedAt,
      scope,
      onPersisted: (messages) => options.onPersisted?.(session.id, messages),
      ...(options.onInvalidated ? { onInvalidated: options.onInvalidated } : {}),
    }),
  }
}

export interface ArchiveBlankChatLiveVoiceCallOptions extends Omit<
  OpenChatForLiveVoiceCallOptions,
  "onInvalidated"
> {
  toolRecords?: readonly RealtimeToolRecord[]
}

/**
 * Archive a call that ended without a chat: make one and write the complete
 * bilateral transcript (user + assistant turns and tool records) into it (LV4,
 * BV01).
 *
 * Returns the created `sessionId`, or `null` when nothing was spoken or the
 * captured account database scope is no longer active.
 */
export async function archiveBlankChatLiveVoiceCall({
  toolRecords = [],
  ...options
}: ArchiveBlankChatLiveVoiceCallOptions): Promise<string | null> {
  const turns = options.turns.filter((turn) => Boolean(turn.text?.trim()))
  if (turns.length === 0 && toolRecords.length === 0) return null

  const chat = await openChatForLiveVoiceCall({ ...options, turns })
  if (!chat) return null
  try {
    await chat.persister.flush(turns, toolRecords)
  } finally {
    chat.persister.dispose()
  }
  return chat.sessionId
}
