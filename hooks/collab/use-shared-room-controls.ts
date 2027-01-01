"use client"

/**
 * What the shared-conversation panel shows of a room, as the server has it.
 *
 * Each part is its own question (`useServerAnswer`), asked once when the panel
 * opens and again only when something that changes it happened. What happened
 * is read off the local mirror, which the room's stream keeps current: its
 * events say which parts they touch, and its policy revision moves with every
 * change of membership or settings. The starting point is read before the first
 * question goes out, so an event that arrives meanwhile is never missed.
 */

import { useEffect, useRef, useState } from "react"
import Dexie from "dexie"
import type {
  ApprovalRequest,
  AuthorizationAuditEvent,
  BreakGlassGrant,
  RunLease,
  RunQueueItem,
  SessionAction,
  SessionEventKind,
  SessionInvite,
  SessionMembership,
  SharedSession,
} from "@cognia/agent-config-types"

import { CollabError } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { authorizeSessionAction } from "@/lib/collab/session-permissions"
import { sharedChatCacheKey } from "@/lib/db/collab-chat-mirror"
import { getDb } from "@/lib/db/schema"

import { useServerAnswer, type ServerAnswer } from "./use-server-answer"

type RoomPart = "session" | "members" | "approvals" | "lease" | "queue" | "invites" | "audit"

const ROOM_PARTS_CHANGED_BY_POLICY: readonly RoomPart[] = ["session", "members", "invites", "audit"]

function partsChangedBy(kind: SessionEventKind, asleep: boolean): readonly RoomPart[] {
  // An asleep room records why each message stayed unanswered (ADR-0177).
  if (kind.startsWith("message.")) return asleep ? ["audit"] : []
  if (kind.startsWith("run.")) return ["lease", "queue"]
  if (kind.startsWith("approval.")) return ["approvals", "audit"]
  if (kind.startsWith("member.")) return ROOM_PARTS_CHANGED_BY_POLICY
  return ["session"]
}

interface RoomMark {
  sequence: number
  policyRevision: number
  connected: boolean
  /** Kinds of the events after the mark this one was read from. */
  news: SessionEventKind[]
}

async function readRoomMark(key: string, since: RoomMark | null): Promise<RoomMark> {
  const db = getDb()
  const state = await db.collabChatSyncStates.get(key)
  const events = db.collabChatEvents
    .where("[sessionId+sequence]")
    .between([key, since?.sequence ?? Dexie.minKey], [key, Dexie.maxKey], false, true)
  const at = {
    policyRevision: state?.policyRevision ?? since?.policyRevision ?? 0,
    connected: state?.connected ?? false,
  }
  if (!since) {
    const [last] = (await events.reverse().limit(1).keys()) as unknown as [string, number][]
    return { ...at, sequence: last?.[1] ?? 0, news: [] }
  }
  const news = await events.toArray()
  return {
    ...at,
    sequence: news.at(-1)?.sequence ?? since.sequence,
    news: news.map((event) => event.kind),
  }
}

export interface SharedRoomControls {
  session: ServerAnswer<SharedSession>
  members: ServerAnswer<SessionMembership[]>
  approvals: ServerAnswer<ApprovalRequest[]>
  lease: ServerAnswer<RunLease | null>
  queue: ServerAnswer<RunQueueItem[]>
  /** Asked only of somebody who may manage members. */
  invites: ServerAnswer<SessionInvite[]>
  /** Asked only of somebody who may read the audit. */
  audit: ServerAnswer<AuthorizationAuditEvent[]>
  /** Asked only of an organization admin. */
  grants: ServerAnswer<BreakGlassGrant[]>
  isOrgAdmin: boolean
  me: SessionMembership | null
  may: (action: SessionAction) => boolean
  /** Nothing to show yet. */
  loading: boolean
  /** Some part could not be read; what is shown may be from before. */
  failed: boolean
  /** The server says this person is not in the room, or there is none. */
  accessLost: boolean
  retry: () => void
}

/** `context` null asks nothing: no server, another org, or a closed panel. */
export function useSharedRoomControls(
  context: CurrentCollabContext | null,
  sharedSessionId: string | null,
  asleep: boolean
): SharedRoomControls {
  const orgId = context?.orgId ?? ""
  const id = sharedSessionId ?? ""
  const key =
    context && sharedSessionId
      ? sharedChatCacheKey(orgId, sharedSessionId, context.client.baseUrl)
      : null
  const [marked, setMarked] = useState<string | null>(null)
  const asking = key !== null && marked === key ? context : null

  const session = useServerAnswer(asking, `room:${id}:session`, [], ({ client }) =>
    client.getSharedSession(orgId, id)
  )
  const members = useServerAnswer(asking, `room:${id}:members`, [], ({ client }) =>
    client.listSessionMembers(orgId, id)
  )
  const approvals = useServerAnswer(asking, `room:${id}:approvals`, [], ({ client }) =>
    client.listSessionApprovals(orgId, id)
  )
  const lease = useServerAnswer(asking, `room:${id}:lease`, [], ({ client }) =>
    client.getActiveSessionRunLease(orgId, id)
  )
  const queue = useServerAnswer(asking, `room:${id}:queue`, [], ({ client }) =>
    client.listSessionRunQueue(orgId, id)
  )
  const standing = useServerAnswer(asking, "my-memberships", ["membership"], ({ client }) =>
    client.myMemberships(orgId)
  )

  const me = members.value?.find((member) => member.userId === context?.userId) ?? null
  const policyRevision = session.value?.policyRevision ?? 0
  const may = (action: SessionAction) => authorizeSessionAction(me, action, policyRevision).allowed
  const orgRole = standing.value?.orgRole
  const isOrgAdmin = orgRole === "owner" || orgRole === "admin"

  const invites = useServerAnswer(
    may("session.manageMembers") ? asking : null,
    `room:${id}:invites`,
    [],
    ({ client }) => client.listSessionInvites(orgId, id)
  )
  const audit = useServerAnswer(
    may("session.auditMetadata") ? asking : null,
    `room:${id}:audit`,
    [],
    ({ client }) => client.listSessionAuthorizationAudit(orgId, id)
  )
  const grants = useServerAnswer(
    isOrgAdmin ? asking : null,
    `room:${id}:grants`,
    [],
    ({ client }) =>
      // Refused for an admin who may not open emergency access here: nothing to end.
      client.listSessionBreakGlassGrants(orgId, id).catch((): BreakGlassGrant[] => [])
  )

  const parts = { session, members, approvals, lease, queue, invites, audit }
  const latest = useRef({ parts, asleep })
  useEffect(() => {
    latest.current = { parts, asleep }
  })
  useEffect(() => {
    if (!key) return
    let seen: RoomMark | null = null
    // `Dexie.liveQuery`, not a named import: dexie's CJS build makes that undefined.
    const subscription = Dexie.liveQuery(() => readRoomMark(key, seen)).subscribe({
      next: (mark) => {
        const before = seen
        seen = mark
        if (!before) {
          setMarked(key)
          return
        }
        const { parts, asleep } = latest.current
        const changed = new Set(mark.news.flatMap((kind) => partsChangedBy(kind, asleep)))
        if (mark.policyRevision !== before.policyRevision)
          for (const part of ROOM_PARTS_CHANGED_BY_POLICY) changed.add(part)
        // A lease that ran out while the stream was down left no event behind.
        if (mark.connected && !before.connected) changed.add("lease").add("queue")
        for (const part of changed) parts[part].reload()
      },
      error: (error) => {
        console.warn("shared controls refresh unavailable", error)
        // The server answers all the same; only following along is lost.
        setMarked(key)
      },
    })
    return () => {
      subscription.unsubscribe()
      setMarked(null)
    }
  }, [key])

  const asked = [...Object.values(parts), standing]
  return {
    ...parts,
    grants,
    isOrgAdmin,
    me,
    may,
    loading: key !== null && (!session.value || !members.value) && !session.error && !members.error,
    failed: asked.some((answer) => answer.error !== null),
    accessLost: [session, members].some(
      ({ error }) => error instanceof CollabError && error.isAccessLost
    ),
    retry: () => {
      for (const answer of asked) if (answer.error !== null) answer.reload()
    },
  }
}
