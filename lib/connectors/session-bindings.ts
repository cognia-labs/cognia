/**
 * IM conversation ↔ ChatSession binding lookups (control-plane multi-session).
 *
 * Historically the connector runtime kept exactly one ChatSession per IM
 * conversation and found it with a full-table scan
 * (`findSessionByConversationKey`). The control-plane completion adds
 * multi-session support (`/new` / `/switch` / `/sessions`), which needs to
 * enumerate every session bound to a conversation and track which one is
 * active. Both are O(log n) now that `sessions.platformConversationKey` is
 * indexed (Dexie v85).
 *
 * These helpers live in their own module (rather than `runtime.ts`) so the
 * command dispatcher can reuse them without importing the heavy runtime
 * install path — avoiding an import cycle (runtime → session-bindings, never
 * the reverse). `runtime.ts` re-exports `findSessionByConversationKey` so
 * existing importers (`scheduled-outbound.ts`, `use-history-hydration.ts`)
 * keep working unchanged.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import {
  deliveryTargetFromEvent,
  type NormalizedInboundEvent,
} from "@cognia/plugin-contract/types/connectors/event"
import type { ConversationOverrideRow } from "@/lib/db/connector-types"
import {
  buildConversationKey,
  CONVERSATION_KEY_SEP,
  parseConversationKey,
} from "@cognia/plugin-contract/types/connectors/event"
import { getDb, type CogniaDB } from "@/lib/db/schema"
import { roomKindOf } from "@/lib/chat/room/kind"
import { initialRoomMemoryFields } from "@/lib/chat/room/settings"
import { assertChannelMayLink } from "./ssh-workspace-channel"
import type { SiblingConversation } from "@cognia/plugin-contract/lib/connectors/session-bindings"
export type { SiblingConversation } from "@cognia/plugin-contract/lib/connectors/session-bindings"

/**
 * The ChatSession an IM conversation is working in: the one `/new` or
 * `/switch` chose, else the most recently updated of those bound to it.
 * `undefined` when none is. Never creates a row.
 */
export async function findSessionByConversationKey(
  conversationKey: string
): Promise<ChatSession | undefined> {
  const override = await getDb()
    .conversationOverrides.where("conversationKey")
    .equals(conversationKey)
    .first()
  return findActiveSessionForConversation(conversationKey, override)
}

/** Where stored work (a schedule, a sent card) was started from. */
export interface SessionOrigin {
  sessionId: string
  /** The project that chat was in; `null` for none. Left out when it was not recorded. */
  projectId?: string | null
}

/**
 * The ChatSession stored work goes on in: the one it was started from, however
 * the conversation has been switched since. Once that chat is deleted the
 * conversation's current one takes over, but only inside the same project:
 * another project's files and instructions are not what was asked for.
 */
export async function findOriginSession(
  conversationKey: string,
  origin?: SessionOrigin
): Promise<ChatSession | undefined> {
  const own = origin && (await findBoundSession(conversationKey, origin.sessionId))
  if (own) return own
  const current = await findSessionByConversationKey(conversationKey)
  if (origin?.projectId === undefined) return current
  return (current?.projectId ?? null) === origin.projectId ? current : undefined
}

/**
 * The named session when this conversation may work in it: it is bound here, or
 * it is another private Lark thread of the same chat. Authority-only agent
 * transcripts are never connector targets.
 */
async function findBoundSession(
  conversationKey: string,
  sessionId: string
): Promise<ChatSession | undefined> {
  const session = await getDb().sessions.get(sessionId)
  if (!session || session.agentTurnOwner) return undefined
  const boundTo = session.platformConversationKey ?? session.platformBinding?.conversationKey
  return boundTo === conversationKey || isPrivateLarkChatSession(conversationKey, session)
    ? session
    : undefined
}

/**
 * List every ChatSession bound to the given IM conversation, newest first.
 * Powers `/sessions` and `/switch` resolution.
 */
export async function listSessionsByConversationKey(
  conversationKey: string
): Promise<ChatSession[]> {
  const db = getDb()
  const indexed = await db.sessions
    .where("platformConversationKey")
    .equals(conversationKey)
    .filter((s) => !s.agentTurnOwner)
    .toArray()
  if (indexed.length > 0) {
    return indexed.sort((a, b) => b.updatedAt - a.updatedAt)
  }
  const matches: ChatSession[] = []
  await db.sessions.each((s) => {
    if (s.agentTurnOwner || s.platformConversationKey) return
    if (s.platformBinding?.conversationKey === conversationKey) matches.push(s)
  })
  return matches.sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * List a Lark chat's sessions across its thread keys, including the legacy
 * base-chat binding. Private-chat commands opt into this enumeration; other
 * platforms retain their exact-conversation lookup.
 */
export async function listSessionsByConversationChat(
  conversationKey: string
): Promise<ChatSession[]> {
  let parsed
  try {
    parsed = parseConversationKey(conversationKey)
  } catch {
    return listSessionsByConversationKey(conversationKey)
  }
  if (parsed.platform !== "lark") return listSessionsByConversationKey(conversationKey)
  const baseKey = buildConversationKey(parsed.platform, parsed.adapterId, parsed.remoteChatId)
  const threadPrefix = `${baseKey}${CONVERSATION_KEY_SEP}`
  const db = getDb()
  const [base, threads] = await Promise.all([
    // Keep pre-v85 base sessions readable even after new indexed threads
    // exist: the exact-key helper owns the legacy backfill fallback.
    listSessionsByConversationKey(baseKey),
    db.sessions
      .where("platformConversationKey")
      .startsWith(threadPrefix)
      .filter((s) => !s.agentTurnOwner)
      .toArray(),
  ])
  return [...base, ...threads].sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * Sessions bound to the SAME remote chat through OTHER adapter instances
 * (W5 multi-bot same-group collaboration). Sibling = same platform + same
 * `remoteChatId`, different `adapterId`. Thread-scoped keys (4-part) are
 * excluded on both sides of the comparison — a sibling conversation is the
 * base group binding, which is what `team_post_to_chat` targets.
 *
 * There is no index on `remoteChatId` (it sits mid-key), so this is a
 * filter-scan over platform-bound sessions — acceptable at session-table
 * scale, mirroring the legacy-fallback scans above. Newest session wins per
 * sibling conversationKey.
 */
export async function listSiblingConversations(
  conversationKey: string
): Promise<SiblingConversation[]> {
  let origin
  try {
    origin = parseConversationKey(conversationKey)
  } catch {
    return []
  }
  const db = getDb()
  const bound = await db.sessions
    .filter((s) => !s.agentTurnOwner && s.platformConversationKey != null)
    .toArray()
  const newestByKey = new Map<string, ChatSession>()
  for (const s of bound.sort((a, b) => b.updatedAt - a.updatedAt)) {
    const key = s.platformConversationKey!
    let parsed
    try {
      parsed = parseConversationKey(key)
    } catch {
      continue
    }
    if (parsed.threadId) continue
    if (parsed.platform !== origin.platform) continue
    if (parsed.remoteChatId !== origin.remoteChatId) continue
    if (parsed.adapterId === origin.adapterId) continue
    if (!newestByKey.has(key)) newestByKey.set(key, s)
  }
  return [...newestByKey.entries()].map(([key, s]) => ({
    adapterId: parseConversationKey(key).adapterId,
    conversationKey: key,
    sessionId: s.id,
  }))
}

/**
 * Resolve the active ChatSession for a conversation: the one pointed to by
 * `override.activeSessionId` (set by `/new` / `/switch`) when it still exists
 * and is bound to this conversation, or explicitly selected from another
 * private Lark thread in the same chat. Otherwise use the most-recently-updated
 * bound session, or `undefined` (caller creates one). Never creates a row.
 */
export async function findActiveSessionForConversation(
  conversationKey: string,
  override?: Pick<ConversationOverrideRow, "activeSessionId"> | undefined
): Promise<ChatSession | undefined> {
  const active =
    override?.activeSessionId && (await findBoundSession(conversationKey, override.activeSessionId))
  return active || (await listSessionsByConversationKey(conversationKey))[0]
}

function isPrivateLarkChatSession(conversationKey: string, session: ChatSession): boolean {
  const binding = session.platformBinding
  if (session.agentTurnOwner || !binding || binding.platform !== "lark") return false
  const ref = binding.conversationRef
  if (
    ref.channelKind !== "private" &&
    ref.scopeKind !== "private" &&
    ref.replyInThread !== true &&
    binding.deliveryTarget?.address.scopeKind !== "private"
  ) {
    return false
  }
  try {
    const current = parseConversationKey(conversationKey)
    const selected = parseConversationKey(binding.conversationKey)
    return (
      current.platform === "lark" &&
      selected.platform === "lark" &&
      current.adapterId === selected.adapterId &&
      current.remoteChatId === selected.remoteChatId
    )
  } catch {
    return false
  }
}

/**
 * Resolve an old Inbox link without changing the remote conversation's active session.
 *
 * What the link names must belong to this conversation: an inconsistent link
 * opens nothing. Once `complete` says nothing more can arrive from a paired
 * Host, a deleted message opens its session and a deleted session the
 * conversation's current one.
 */
export async function resolveConversationLinkSession(
  conversationKey: string,
  target: { sessionId?: string; messageId?: string } = {},
  { complete = true }: { complete?: boolean } = {}
): Promise<ChatSession | undefined> {
  const db = getDb()
  const message = target.messageId ? await db.messages.get(target.messageId) : undefined
  if (target.messageId && !message && !complete) return undefined
  if (message && target.sessionId && message.sessionId !== target.sessionId) return undefined
  const named = target.sessionId ?? message?.sessionId
  if (named) {
    const session = await db.sessions.get(named)
    if (session)
      return !session.agentTurnOwner && session.platformBinding?.conversationKey === conversationKey
        ? session
        : undefined
    if (!complete) return undefined
  }
  const override = await db.conversationOverrides
    .where("conversationKey")
    .equals(conversationKey)
    .first()
  const active = await findActiveSessionForConversation(conversationKey, override)
  if (active) return active
  // Group tabs and group menus open with the 3-part base chat key even when
  // all conversations in the group live in threads. Fall back to the
  // newest session for that chat rather than reporting "Conversation unavailable".
  try {
    const parsed = parseConversationKey(conversationKey)
    if (parsed.platform === "lark" && !parsed.threadId) {
      const chatSessions = await listSessionsByConversationChat(conversationKey)
      return chatSessions[0]
    }
  } catch {
    // Non-parseable key — leave undefined.
  }
  return undefined
}

/**
 * Create a ChatSession bound to the given platform conversation. Sets both
 * `platformBinding` and the denormalized `platformConversationKey` index
 * column (v85) so multi-session enumeration finds it.
 */
export async function createPlatformSession(
  event: NormalizedInboundEvent,
  characterId: string | undefined
): Promise<ChatSession> {
  const now = Date.now()
  const deliveryTarget = deliveryTargetFromEvent(event)
  const platformBinding: NonNullable<ChatSession["platformBinding"]> = {
    platform: event.platform,
    adapterId: event.adapterId,
    conversationKey: event.conversationKey,
    conversationRef: event.conversationRef,
    ...(deliveryTarget ? { deliveryTarget } : {}),
    scopeKind: event.channel.kind,
  }
  const session: ChatSession = {
    id: crypto.randomUUID(),
    title: event.channel.name ?? event.sender.displayName ?? event.conversationKey,
    kind: "direct",
    characterId,
    platformBinding,
    platformConversationKey: event.conversationKey,
    // A group starts with memory off: more than one person reads what an
    // assistant recalls there (ADR-0177, ADR-0252 §6). A direct chat keeps
    // the account's default.
    ...initialRoomMemoryFields(roomKindOf({ platformBinding })),
    createdAt: now,
    updatedAt: now,
    programmaticCreator: "connector",
  }
  await getDb().sessions.add(session)
  return session
}

/** Refresh mutable delivery anchors without changing the stable conversation binding. */
export async function refreshPlatformSessionBinding(
  session: ChatSession,
  event: NormalizedInboundEvent
): Promise<ChatSession> {
  if (!session.platformBinding) return session
  const deliveryTarget = deliveryTargetFromEvent(event)
  const updated: ChatSession = {
    ...session,
    platformBinding: {
      ...session.platformBinding,
      conversationRef: event.conversationRef,
      ...(deliveryTarget ? { deliveryTarget } : {}),
      scopeKind: event.channel.kind,
    },
    updatedAt: Date.now(),
  }
  await getDb().sessions.put(updated)
  return updated
}

export interface ContinuableSessionEntry {
  session: ChatSession
  originKind: "desktop" | "im"
  originLabel: string
  continuityState?: string
}

const ACTIVE_CONTINUITY_GOAL_STATUSES = new Set([
  "running",
  "paused",
  "planning",
  "step_complete",
  "budget_limited",
  "turn_limited",
])

/**
 * Enumerate recent non-archived user sessions across Desktop and IM channels
 * for verified Host-owner continuation (`/sessions all` and `/resume`, F8).
 */
export async function listCrossChannelContinuableSessions(
  limit = 10
): Promise<ContinuableSessionEntry[]> {
  const db = getDb()
  const all = await db.sessions.filter((s) => !s.agentTurnOwner && s.archivedAt == null).toArray()
  const recent = all
    .sort((a, b) => (b.lastMessageAt ?? b.updatedAt) - (a.lastMessageAt ?? a.updatedAt))
    .slice(0, Math.max(1, limit))
  if (recent.length === 0) return []

  const sessionIdList = recent.map((s) => s.id)
  const [goals, runs] = await Promise.all([
    db.chatGoals
      .where("sessionId")
      .anyOf(sessionIdList)
      .filter((g) => ACTIVE_CONTINUITY_GOAL_STATUSES.has(g.status))
      .toArray()
      .catch(() => []),
    db.executionRuns
      .where("sessionId")
      .anyOf(sessionIdList)
      .filter((r) => r.status === "running")
      .toArray()
      .catch(() => []),
  ])

  const goalBySession = new Map<string, string>()
  for (const goal of goals) {
    if (!goalBySession.has(goal.sessionId)) goalBySession.set(goal.sessionId, `goal:${goal.status}`)
  }
  const runningBySession = new Set<string>()
  for (const run of runs) {
    if (run.sessionId) runningBySession.add(run.sessionId)
  }

  return recent.map((session) => ({
    session,
    originKind: session.platformBinding ? "im" : "desktop",
    originLabel: session.platformBinding ? session.platformBinding.platform : "Desktop",
    continuityState:
      goalBySession.get(session.id) ??
      (runningBySession.has(session.id) ? "run:running" : undefined),
  }))
}

/**
 * Rebind an existing Desktop or cross-channel ChatSession to the current
 * private IM conversation so subsequent turns continue that exact session.
 * Throws {@link SshWorkspaceChannelRefusal} for a conversation in a
 * lightweight SSH workspace, and writes nothing.
 */
export async function rebindConversationToSession(
  event: NormalizedInboundEvent,
  target: ChatSession
): Promise<ChatSession> {
  assertChannelMayLink(target)
  const now = Date.now()
  const deliveryTarget = deliveryTargetFromEvent(event)
  const platformBinding: NonNullable<ChatSession["platformBinding"]> = {
    platform: event.platform,
    adapterId: event.adapterId,
    conversationKey: event.conversationKey,
    conversationRef: event.conversationRef,
    ...(deliveryTarget ? { deliveryTarget } : {}),
    scopeKind: event.channel.kind,
  }
  const updated: ChatSession = {
    ...target,
    platformBinding,
    platformConversationKey: event.conversationKey,
    updatedAt: now,
  }
  await getDb().sessions.put(updated)
  return updated
}

/** Whether any conversation still has list state to move, or no read state yet. */
async function hasLegacyConversationListState(db: CogniaDB): Promise<boolean> {
  const bound = await db.sessions
    .filter((session) => !session.agentTurnOwner && !!session.platformBinding)
    .toArray()
  if (!bound.length) return false
  const readStates = await db.sessionState.bulkGet(bound.map((session) => session.id))
  if (readStates.includes(undefined)) return true
  const conversationKeys = new Set(bound.map((session) => session.platformBinding!.conversationKey))
  const unconsumed = await db.conversationOverrides
    .filter(
      (override) =>
        (Object.hasOwn(override, "pinned") || Object.hasOwn(override, "archived")) &&
        conversationKeys.has(override.conversationKey)
    )
    .count()
  return unconsumed > 0
}

/**
 * Consume legacy Inbox list preferences into the shared session model.
 * Removing consumed fields makes subsequent unpin/unarchive operations stable.
 * The conversation-level read watermark is retained for older consumers.
 */
export async function migrateLegacyConversationListState(scope?: {
  conversationKey: string
  sessionId?: string
  overwrite?: boolean
}): Promise<void> {
  const db = getDb()
  // The write below locks the conversation and message tables, and this runs at
  // every start: the conversation being opened waited behind it for nothing.
  // Everything is read again inside the lock.
  if (!scope && !(await hasLegacyConversationListState(db))) return
  await db.transaction(
    "rw",
    db.sessions,
    db.conversationOverrides,
    db.sessionState,
    db.messages,
    async () => {
      const overrides = scope
        ? await db.conversationOverrides
            .where("conversationKey")
            .equals(scope.conversationKey)
            .toArray()
        : await db.conversationOverrides.toArray()
      for (const override of overrides) {
        const sessions = await db.sessions
          .filter(
            (session) =>
              !session.agentTurnOwner &&
              session.platformBinding?.conversationKey === override.conversationKey &&
              (!scope?.sessionId || session.id === scope.sessionId)
          )
          .toArray()
        if (!sessions.length) continue
        const hasPinned = Object.prototype.hasOwnProperty.call(override, "pinned")
        const hasArchived = Object.prototype.hasOwnProperty.call(override, "archived")
        for (const session of sessions) {
          if (hasPinned || hasArchived) {
            await db.sessions
              .where("id")
              .equals(session.id)
              .modify((row) => {
                const changesPinned = hasPinned && (scope?.overwrite || row.pinned === undefined)
                const changesArchived =
                  hasArchived && (scope?.overwrite || row.archivedAt === undefined)
                if (changesPinned || changesArchived) {
                  // Match bulkSetSessionsPinned: sync advances, display recency stays.
                  row.lastMessageAt ??= row.updatedAt
                  row.updatedAt = Date.now()
                }
                if (changesPinned) row.pinned = override.pinned === true
                if (changesArchived) {
                  if (override.archived) row.archivedAt = override.updatedAt
                  else delete row.archivedAt
                }
              })
          }
          if (override.lastReadAt !== undefined && !(await db.sessionState.get(session.id))) {
            const messages = await db.messages.where("sessionId").equals(session.id).toArray()
            await db.sessionState.put({
              sessionId: session.id,
              lastReadAt: override.lastReadAt,
              unreadCount: messages.filter(
                (message) =>
                  message.createdAt > override.lastReadAt! &&
                  message.role === "user" &&
                  message.metadata?.platformMessage != null
              ).length,
              updatedAt: Date.now(),
            })
          }
        }
        if (hasPinned || hasArchived) {
          await db.conversationOverrides
            .where("id")
            .equals(override.id)
            .modify((row) => {
              delete row.pinned
              delete row.archived
              row.updatedAt = Date.now()
            })
        }
      }
      // Legacy sessions without an override had no read watermark either.
      const bound = await db.sessions
        .filter(
          (session) =>
            !session.agentTurnOwner &&
            !!session.platformBinding &&
            (!scope || session.platformBinding.conversationKey === scope.conversationKey) &&
            (!scope?.sessionId || session.id === scope.sessionId)
        )
        .toArray()
      for (const session of bound) {
        if (await db.sessionState.get(session.id)) continue
        const messages = await db.messages.where("sessionId").equals(session.id).toArray()
        await db.sessionState.put({
          sessionId: session.id,
          lastReadAt: 0,
          unreadCount: messages.filter(
            (message) => message.role === "user" && message.metadata?.platformMessage != null
          ).length,
          updatedAt: Date.now(),
        })
      }
    }
  )
}
