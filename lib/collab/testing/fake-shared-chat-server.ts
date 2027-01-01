/**
 * The shared-conversation half of the collaboration service, in memory.
 *
 * Follows `crates/cognia-collab-server/src/chat_api.rs` for what a conversion
 * and a share-from-now depend on: an operation id names one room and one event,
 * an import is all or nothing and only into an unfinished room, a message is
 * corrected by its author alone, and a room is deleted from a known revision.
 * `client` is one signed-in person's `CollabClient`; every method is a mock.
 */

import type {
  SessionEvent,
  SessionMembership,
  SharedSession,
  SharedSessionStatus,
} from "@cognia/agent-config-types"
import {
  CollabConflictError,
  CollabError,
  SESSION_IMPORT_BATCH_LIMIT,
  type SessionImportEvent,
} from "../client"

const PAGE_SIZE = 200

interface Room {
  session: SharedSession
  createdOperation: string
  events: SessionEvent[]
  members: SessionMembership[]
}

interface EventInput {
  kind: string
  payload: Record<string, unknown>
  operationId: string
  actorLabel?: string
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

export interface FakeSharedChatServerOptions {
  userId?: string
  baseUrl?: string
  /** A request body of this many characters is refused with 413. */
  bodyLimit?: number
}

export function createFakeSharedChatServer(options: FakeSharedChatServerOptions = {}) {
  const userId = options.userId ?? "user_1"
  const rooms = new Map<string, Room>()
  let ids = 0
  let now = 1_000

  const roomOf = (sessionId: string): Room => {
    const room = rooms.get(sessionId)
    if (!room) throw new CollabError(404, "not found")
    return room
  }
  const store = (room: Room, input: EventInput): SessionEvent => {
    const event: SessionEvent = {
      id: `event_${++ids}`,
      sessionId: room.session.id,
      sequence: room.events.length + 1,
      kind: input.kind as SessionEvent["kind"],
      actor: { kind: "human", id: userId },
      payload: copy(input.payload),
      createdAt: ++now,
      operationId: input.operationId,
    }
    room.events.push(event)
    return copy(event)
  }
  const refuseLargeBody = (body: unknown) => {
    if (options.bodyLimit !== undefined && JSON.stringify(body).length > options.bodyLimit)
      throw new CollabError(413, "length limit exceeded")
  }
  /** The stored event of an operation, or a conflict when it stored another one. */
  const replayed = (room: Room, input: EventInput): SessionEvent | undefined => {
    const event = room.events.find((stored) => stored.operationId === input.operationId)
    if (!event) return undefined
    if (
      event.kind !== input.kind ||
      JSON.stringify(event.payload) !== JSON.stringify(copy(input.payload))
    )
      throw new CollabConflictError("operation reused", { reason: "operation_reused" })
    return copy(event)
  }

  const client = {
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    identity: jest.fn(async (orgId: string) => ({ userId, orgId })),
    createSharedSession: jest.fn(
      async (
        orgId: string,
        workspaceId: string,
        input: { title: string; operationId: string; importing?: boolean }
      ): Promise<SharedSession> => {
        for (const room of rooms.values()) {
          if (room.createdOperation !== input.operationId || room.session.orgId !== orgId) continue
          if (room.session.workspaceId === workspaceId) return copy(room.session)
          throw new CollabConflictError("operation reused", { reason: "operation_reused" })
        }
        const id = `room_${++ids}`
        const session: SharedSession = {
          id,
          orgId,
          workspaceId,
          title: input.title,
          status: input.importing ? "importing" : "active",
          createdBy: { kind: "human", id: userId },
          createdAt: ++now,
          updatedAt: now,
          revision: 1,
          policyRevision: 1,
          toolDetail: "summary",
        }
        const owner: SessionMembership = {
          sessionId: id,
          userId,
          role: "owner",
          approver: true,
          guest: false,
          createdAt: now,
          updatedAt: now,
        }
        rooms.set(id, {
          session,
          createdOperation: input.operationId,
          events: [],
          members: [owner],
        })
        return copy(session)
      }
    ),
    getSharedSession: jest.fn(async (_orgId: string, sessionId: string) =>
      copy(roomOf(sessionId).session)
    ),
    updateSharedSession: jest.fn(
      async (
        _orgId: string,
        sessionId: string,
        input: { status?: SharedSessionStatus; operationId: string; baseRevision: number }
      ) => {
        const { session } = roomOf(sessionId)
        if (session.revision !== input.baseRevision)
          throw new CollabConflictError("conflict", copy(session))
        if (input.status) session.status = input.status
        session.revision += 1
        session.policyRevision += 1
        return copy(session)
      }
    ),
    deleteSharedSession: jest.fn(
      async (
        _orgId: string,
        sessionId: string,
        input: { operationId: string; baseRevision: number }
      ) => {
        const { session } = roomOf(sessionId)
        if (session.revision !== input.baseRevision)
          throw new CollabConflictError("conflict", copy(session))
        rooms.delete(sessionId)
      }
    ),
    listSessionMembers: jest.fn(async (_orgId: string, sessionId: string) =>
      copy(roomOf(sessionId).members)
    ),
    listSessionEvents: jest.fn(async (_orgId: string, sessionId: string, after = 0) =>
      copy(roomOf(sessionId).events.slice(after, after + PAGE_SIZE))
    ),
    importSessionEvents: jest.fn(
      async (_orgId: string, sessionId: string, events: readonly SessionImportEvent[]) => {
        const room = roomOf(sessionId)
        refuseLargeBody({ events })
        if (events.length < 1 || events.length > SESSION_IMPORT_BATCH_LIMIT)
          throw new CollabError(400, "an import carries 1 to 100 events")
        const landed = events.map((event) => replayed(room, event))
        if (room.session.status !== "importing" && landed.includes(undefined))
          throw new CollabError(409, "session_not_importing")
        return events.map((event, index) => landed[index] ?? store(room, event))
      }
    ),
    appendSessionEvent: jest.fn(async (_orgId: string, sessionId: string, input: EventInput) => {
      const room = roomOf(sessionId)
      refuseLargeBody(input)
      const landed = replayed(room, input)
      if (landed) return landed
      if (input.kind === "message.created") {
        if (room.session.status !== "importing" && input.payload.role !== "user")
          throw new CollabError(400, "human posts require the user role")
      } else {
        const target = room.events.find(
          (event) =>
            event.kind === "message.created" &&
            event.payload.messageId === input.payload.targetMessageId
        )
        if (!target) throw new CollabError(404, "not found")
        const author = (target.payload.author ?? target.actor) as { kind: string; id: string }
        if (input.kind === "message.corrected" && (author.kind !== "human" || author.id !== userId))
          throw new CollabError(403, "forbidden")
      }
      return store(room, input)
    }),
    initializeSessionAttachment: jest.fn(
      async (_orgId: string, sessionId: string, input: { fileName: string }) => ({
        attachment: { id: `att_${++ids}`, sessionId, fileName: input.fileName },
        ticket: "ticket",
      })
    ),
    uploadSessionAttachment: jest.fn(
      async (_orgId: string, _attachmentId: string, _ticket: string, _bytes: Uint8Array) =>
        undefined
    ),
    commitSessionAttachment: jest.fn(
      async (_orgId: string, _sessionId: string, _attachmentId: string, _eventId: string) =>
        undefined
    ),
  }

  return {
    client,
    /** Live rooms, oldest first. */
    rooms: () => [...rooms.values()].map((room) => copy(room.session)),
    room: (sessionId: string) => copy(roomOf(sessionId).session),
    events: (sessionId: string) => copy(roomOf(sessionId).events),
    /** Someone else joins. */
    join: (sessionId: string, member: string) =>
      void roomOf(sessionId).members.push({
        sessionId,
        userId: member,
        role: "member",
        approver: false,
        guest: false,
        createdAt: ++now,
        updatedAt: now,
      }),
    /**
     * What the messages of a room say now, as [id, text] in order: corrected
     * texts as corrected, redacted messages absent.
     */
    transcript: (sessionId: string): [string, string][] => {
      const texts = new Map<string, string>()
      for (const { kind, payload } of roomOf(sessionId).events) {
        const id = String(payload.messageId ?? payload.targetMessageId)
        const parts = (payload.parts ?? []) as { text?: string }[]
        if (kind === "message.redacted") texts.delete(id)
        else if (kind === "message.created" || kind === "message.corrected")
          texts.set(id, parts.map((part) => part.text ?? "").join(""))
      }
      return [...texts]
    },
    /** How many requests the client made, across all of its methods. */
    requests: () =>
      Object.values(client).reduce(
        (count, method) => count + (jest.isMockFunction(method) ? method.mock.calls.length : 0),
        0
      ),
  }
}

export type FakeSharedChatServer = ReturnType<typeof createFakeSharedChatServer>
