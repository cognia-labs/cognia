/**
 * Directed messages between the Bots and Squads of one workspace (ADR-0278):
 * who may contact whom (`peerRoutes`), and every message with its receipt
 * (`peerMessages`).
 *
 * A route is one direction and holds both halves of its consent: the sender's
 * side says it may contact, the receiver's side says it accepts, and either
 * half alone opens nothing. Only a person writes a route.
 *
 * A request is a small state machine whose every move is one compare-and-set
 * here, so a crash between two moves leaves a row the Bot runner picks up
 * again, and two runners cannot both make the same move. Its reply is a row of
 * its own, written in the transaction that settles the request.
 *
 * Message text is kept 14 days; what remains (who, when, how it ended) lets a
 * run's map draw the exchange for 90.
 *
 * Local to the Host that runs the parties: a paired device reads and answers
 * through the Host, never from a mirrored row.
 */

import Dexie from "dexie"

import { getDb } from "./schema"

export type PeerPartyKind = "bot" | "squad"
/** `bot:<installationId>` or `squad:<teamId>`. */
export type PeerPartyKey = `${PeerPartyKind}:${string}`

/** What a receiver accepts from one sender. A notice never starts anything. */
export type PeerRouteAccepts = "notices" | "requests"
/** Whether an accepted request waits for a person before it starts. */
export type PeerRouteStart = "ask" | "automatic"

export interface PeerRouteRow {
  /** {@link peerRouteId}. */
  id: string
  fromKey: PeerPartyKey
  toKey: PeerPartyKey
  /** The workspace both belong to; empty for account-wide parties. */
  workspaceId: string
  /** The sender's half of the consent. */
  sendAllowedAt?: number
  /** The receiver's half. */
  receiveAllowedAt?: number
  accepts: PeerRouteAccepts
  start: PeerRouteStart
  createdAt: number
  updatedAt: number
}

export type PeerMessageKind = "notice" | "request" | "reply"

export type PeerMessageStatus =
  /** A notice or a reply, readable by its recipient. */
  | "stored"
  /** A request the Host took and has not placed yet. */
  | "accepted"
  | "awaiting_approval"
  /** Cleared to start, by a person or by the route. */
  | "approved"
  /** One runner is starting the receiver. */
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "declined"
  | "expired"
  | "cancelled"

export const OPEN_PEER_REQUEST_STATUSES = [
  "accepted",
  "awaiting_approval",
  "approved",
  "starting",
  "running",
] as const satisfies readonly PeerMessageStatus[]

export type PeerRequestOutcome = Extract<
  PeerMessageStatus,
  "completed" | "failed" | "declined" | "expired" | "cancelled"
>

/** A file or note handed over with a message, read on demand and never inlined. */
export interface PeerMaterial {
  name: string
  mimeType: string
  bytes: number
  /** SHA-256 of the content, so a reader can tell what it read. */
  hash: string
  /** Dropped with the message's text. */
  content?: string
}

export interface PeerMessageRow {
  /** Derived from the sending run and its key, so a repeated send is one row. */
  id: string
  kind: PeerMessageKind
  status: PeerMessageStatus
  /** Raised by every move; a mover names the revision it read. */
  revision: number
  fromKey: PeerPartyKey
  fromName: string
  toKey: PeerPartyKey
  toName: string
  workspaceId: string
  /** Hash of what was sent: the same key with other content is refused. */
  digest: string
  /** The first message of the exchange this one belongs to. */
  chainId: string
  /** The parties that already ran in the chain, the sender last. */
  chain: PeerPartyKey[]
  depth: number
  /** The Bot or Squad run that sent it. Absent on a reply, which the Host writes. */
  sourceRunId?: string
  /** The execution inside that run whose budget pays for a request: an agent's turn. */
  callerRunId?: string
  subject: string
  text: string
  /** Small structured content. */
  data?: Record<string, unknown>
  materials: PeerMaterial[]
  /** On a reply: the request it answers. */
  replyTo?: string
  /** On a reply: how that request ended. */
  outcome?: PeerRequestOutcome
  /** On a request: the commitment run that carries it. */
  delegationRunId?: string
  /** On a request: the receiver's run. */
  targetRunId?: string
  /** On a request to a Bot: the queued delivery. */
  deliveryId?: string
  startedBy?: "person" | "automatic"
  startedAt?: number
  /** Why a request on an automatic route still waits for a person. */
  askReason?: "rate_limited"
  /** Why it did not end well. A code of this module, or the receiver's own words. */
  error?: string
  /** An unanswered request expires here. */
  expiresAt?: number
  /** When the recipient first read it. */
  readAt?: number
  contentPurgedAt?: number
  createdAt: number
  updatedAt: number
  settledAt?: number
}

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
export const PEER_CONTENT_RETENTION_MS = 14 * DAY_MS
export const PEER_MESSAGE_RETENTION_MS = 90 * DAY_MS

export function isOpenPeerRequest(row: Pick<PeerMessageRow, "kind" | "status">): boolean {
  return (
    row.kind === "request" && (OPEN_PEER_REQUEST_STATUSES as readonly string[]).includes(row.status)
  )
}

export function peerRouteId(fromKey: PeerPartyKey, toKey: PeerPartyKey): string {
  return `${fromKey}>${toKey}`
}

export function peerReplyId(requestId: string): string {
  return `${requestId}:reply`
}

/** Both halves of the consent are there. */
export function isPeerRouteOpen(
  route: Pick<PeerRouteRow, "sendAllowedAt" | "receiveAllowedAt"> | undefined
): boolean {
  return route?.sendAllowedAt !== undefined && route.receiveAllowedAt !== undefined
}

/* ── Routes ────────────────────────────────────────────────────────────── */

export function getPeerRoute(
  fromKey: PeerPartyKey,
  toKey: PeerPartyKey
): Promise<PeerRouteRow | undefined> {
  return getDb().peerRoutes.get(peerRouteId(fromKey, toKey))
}

/** Every route this party is on, in either direction. */
export async function listPeerRoutes(party: PeerPartyKey): Promise<PeerRouteRow[]> {
  const db = getDb()
  const [out, into] = await Promise.all([
    db.peerRoutes.where("fromKey").equals(party).toArray(),
    db.peerRoutes.where("toKey").equals(party).toArray(),
  ])
  return [...out, ...into]
}

export interface PeerRouteChange {
  sendAllowed?: boolean
  receiveAllowed?: boolean
  accepts?: PeerRouteAccepts
  start?: PeerRouteStart
}

/**
 * Change one route, from a person's edit. A route neither side allows any more
 * is removed, so a later consent starts from the safe defaults again.
 */
export async function writePeerRoute(
  input: {
    fromKey: PeerPartyKey
    toKey: PeerPartyKey
    workspaceId: string
    change: PeerRouteChange
  },
  now = Date.now()
): Promise<PeerRouteRow | undefined> {
  const { fromKey, toKey, workspaceId, change } = input
  if (fromKey === toKey) throw new Error("A party cannot contact itself")
  const db = getDb()
  return db.transaction("rw", db.peerRoutes, async () => {
    const id = peerRouteId(fromKey, toKey)
    const existing = await db.peerRoutes.get(id)
    const next: PeerRouteRow = {
      ...(existing ?? { id, fromKey, toKey, accepts: "requests", start: "ask", createdAt: now }),
      workspaceId,
      updatedAt: now,
      ...(change.accepts ? { accepts: change.accepts } : {}),
      ...(change.start ? { start: change.start } : {}),
    }
    if (change.sendAllowed === false) delete next.sendAllowedAt
    else if (change.sendAllowed) next.sendAllowedAt ??= now
    if (change.receiveAllowed === false) delete next.receiveAllowedAt
    else if (change.receiveAllowed) next.receiveAllowedAt ??= now
    if (next.sendAllowedAt === undefined && next.receiveAllowedAt === undefined) {
      await db.peerRoutes.delete(id)
      return undefined
    }
    await db.peerRoutes.put(next)
    return next
  })
}

/**
 * Remove the routes of Bots and Squads that no longer exist. A route to a
 * missing party opens nothing, so this only tidies up; a fresh one is left
 * alone, because a new Squad reaches its table a moment after the screen.
 */
export async function sweepPeerRoutes(now = Date.now()): Promise<number> {
  const db = getDb()
  return db.transaction("rw", db.peerRoutes, db.botInstallations, db.agentTeams, async () => {
    const [bots, squads] = await Promise.all([
      db.botInstallations.toCollection().primaryKeys(),
      db.agentTeams.toCollection().primaryKeys(),
    ])
    const known = new Set([...bots.map((id) => `bot:${id}`), ...squads.map((id) => `squad:${id}`)])
    return db.peerRoutes
      .filter(
        (route) =>
          route.updatedAt < now - HOUR_MS && !(known.has(route.fromKey) && known.has(route.toKey))
      )
      .delete()
  })
}

/* ── Messages ──────────────────────────────────────────────────────────── */

export type PeerLimit = "pair" | "run"

export interface PeerSendLimits {
  /** Messages one pair may exchange in one direction within `windowMs`. */
  perPair: number
  /** Messages one run may send. */
  perRun: number
  windowMs: number
}

export type RecordPeerMessageResult =
  | { row: PeerMessageRow; duplicate: boolean }
  | { refused: "key_reused" | "too_many" | "not_allowed" }

/**
 * Store a message once. Its route and the limits are read in the inserting
 * transaction, so a consent withdrawn a moment ago lets nothing more through
 * and two parallel sends cannot both take the last place.
 */
export async function recordPeerMessage(
  row: PeerMessageRow,
  limits: PeerSendLimits
): Promise<RecordPeerMessageResult> {
  const db = getDb()
  return db.transaction("rw", db.peerRoutes, db.peerMessages, async () => {
    const existing = await db.peerMessages.get(row.id)
    if (existing)
      return existing.digest === row.digest
        ? { row: existing, duplicate: true }
        : { refused: "key_reused" as const }
    const route = await db.peerRoutes.get(peerRouteId(row.fromKey, row.toKey))
    if (!isPeerRouteOpen(route) || (row.kind === "request" && route!.accepts !== "requests"))
      return { refused: "not_allowed" as const }
    const [pair, run] = await Promise.all([
      countPairMessages(row.fromKey, row.toKey, row.createdAt - limits.windowMs),
      row.sourceRunId ? db.peerMessages.where("sourceRunId").equals(row.sourceRunId).count() : 0,
    ])
    if (pair >= limits.perPair || run >= limits.perRun) return { refused: "too_many" as const }
    await db.peerMessages.add(row)
    return { row, duplicate: false }
  })
}

function pairRows(fromKey: PeerPartyKey, toKey: PeerPartyKey, since: number) {
  return getDb()
    .peerMessages.where("[fromKey+toKey+createdAt]")
    .between([fromKey, toKey, since], [fromKey, toKey, Dexie.maxKey], false, true)
}

function countPairMessages(
  fromKey: PeerPartyKey,
  toKey: PeerPartyKey,
  since: number
): Promise<number> {
  return pairRows(fromKey, toKey, since)
    .filter((row) => row.kind !== "reply")
    .count()
}

export function getPeerMessage(id: string): Promise<PeerMessageRow | undefined> {
  return getDb().peerMessages.get(id)
}

/** The Host's reply to a request, once it settled. */
export function getPeerReply(requestId: string): Promise<PeerMessageRow | undefined> {
  return getPeerMessage(peerReplyId(requestId))
}

/** A party's messages in both directions, newest first. */
export async function listPeerMessages(party: PeerPartyKey, limit = 50): Promise<PeerMessageRow[]> {
  const db = getDb()
  const side = (index: "[fromKey+createdAt]" | "[toKey+createdAt]") =>
    db.peerMessages
      .where(index)
      .between([party, Dexie.minKey], [party, Dexie.maxKey])
      .reverse()
      .limit(limit)
      .toArray()
  const rows = (await Promise.all([side("[fromKey+createdAt]"), side("[toKey+createdAt]")])).flat()
  return rows.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).slice(0, limit)
}

/** Notices a party has not read, oldest first. */
export function listUnreadPeerNotices(party: PeerPartyKey, limit = 20): Promise<PeerMessageRow[]> {
  return getDb()
    .peerMessages.where("[toKey+createdAt]")
    .between([party, Dexie.minKey], [party, Dexie.maxKey])
    .filter((row) => row.kind === "notice" && row.readAt === undefined && !row.contentPurgedAt)
    .limit(limit)
    .toArray()
}

/** Every request not settled yet, oldest first. */
export async function listOpenPeerRequests(): Promise<PeerMessageRow[]> {
  const rows = await getDb()
    .peerMessages.where("status")
    .anyOf([...OPEN_PEER_REQUEST_STATUSES])
    .toArray()
  return rows.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

/** Everything sent by these runs or started by them, for a run's own view. */
export async function listPeerMessagesOfRuns(runIds: readonly string[]): Promise<PeerMessageRow[]> {
  if (runIds.length === 0) return []
  const table = getDb().peerMessages
  const [sent, received, carried] = await Promise.all([
    table
      .where("sourceRunId")
      .anyOf([...runIds])
      .toArray(),
    table
      .where("targetRunId")
      .anyOf([...runIds])
      .toArray(),
    table
      .where("delegationRunId")
      .anyOf([...runIds])
      .toArray(),
  ])
  const byId = new Map([...sent, ...received, ...carried].map((row) => [row.id, row]))
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

/** A whole exchange, oldest first. */
export async function listPeerChain(chainId: string): Promise<PeerMessageRow[]> {
  const rows = await getDb().peerMessages.where("chainId").equals(chainId).toArray()
  return rows.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
}

/** Record that the recipient read these. The first reading is the receipt. */
export async function markPeerMessagesRead(
  ids: readonly string[],
  reader: PeerPartyKey,
  now = Date.now()
): Promise<void> {
  if (ids.length === 0) return
  const db = getDb()
  await db.transaction("rw", db.peerMessages, async () => {
    for (const row of await db.peerMessages.bulkGet([...ids]))
      if (row && row.toKey === reader && row.readAt === undefined)
        await db.peerMessages.update(row.id, { readAt: now, updatedAt: now })
  })
}

type PeerMove = Partial<
  Pick<
    PeerMessageRow,
    | "status"
    | "delegationRunId"
    | "targetRunId"
    | "deliveryId"
    | "startedBy"
    | "startedAt"
    | "askReason"
    | "error"
  >
>

/**
 * Move a request on, if it is still where the caller read it. `undefined`
 * means somebody else moved it first, and the caller's work is not needed.
 */
export async function movePeerRequest(
  read: Pick<PeerMessageRow, "id" | "revision">,
  move: PeerMove,
  now = Date.now()
): Promise<PeerMessageRow | undefined> {
  const db = getDb()
  return db.transaction("rw", db.peerMessages, async () => {
    const row = await db.peerMessages.get(read.id)
    if (!row || !isOpenPeerRequest(row) || row.revision !== read.revision) return undefined
    const next = { ...row, ...move, revision: row.revision + 1, updatedAt: now }
    await db.peerMessages.put(next)
    return next
  })
}

/**
 * Take one of a pair's automatic starts, or say there is none left. Counted and
 * taken in one transaction, so two requests cannot share the last one.
 */
export async function approvePeerRequestAutomatically(
  read: Pick<PeerMessageRow, "id" | "revision">,
  limit: { starts: number; windowMs: number },
  now = Date.now()
): Promise<{ row: PeerMessageRow } | { refused: "limit" | "moved" }> {
  const db = getDb()
  return db.transaction("rw", db.peerMessages, async () => {
    const row = await db.peerMessages.get(read.id)
    if (!row || row.status !== "accepted" || row.revision !== read.revision)
      return { refused: "moved" as const }
    // A request older than the window may have started inside it, so the scan
    // reaches back one more request lifetime than the count needs.
    const started = await pairRows(row.fromKey, row.toKey, now - limit.windowMs - DAY_MS)
      .filter(
        (other) => other.startedBy === "automatic" && (other.startedAt ?? 0) > now - limit.windowMs
      )
      .count()
    if (started >= limit.starts) return { refused: "limit" as const }
    const next: PeerMessageRow = {
      ...row,
      status: "approved",
      startedBy: "automatic",
      startedAt: now,
      revision: row.revision + 1,
      updatedAt: now,
    }
    await db.peerMessages.put(next)
    return { row: next }
  })
}

export interface PeerSettlement {
  outcome: PeerRequestOutcome
  /** The receiver's run, when the request learned it only at the end. */
  targetRunId?: string
  error?: string
  text?: string
  data?: Record<string, unknown>
  materials?: PeerMaterial[]
}

/**
 * End a request and write its reply, in one transaction. A request ends once:
 * the first settlement stands and a later one changes nothing.
 */
export async function settlePeerRequest(
  id: string,
  settlement: PeerSettlement,
  now = Date.now()
): Promise<{ request: PeerMessageRow; reply: PeerMessageRow } | undefined> {
  const db = getDb()
  return db.transaction("rw", db.peerMessages, async () => {
    const row = await db.peerMessages.get(id)
    if (!row || !isOpenPeerRequest(row)) return undefined
    const request: PeerMessageRow = {
      ...row,
      status: settlement.outcome,
      revision: row.revision + 1,
      ...(settlement.targetRunId ? { targetRunId: settlement.targetRunId } : {}),
      ...(settlement.error ? { error: settlement.error } : {}),
      updatedAt: now,
      settledAt: now,
    }
    const reply: PeerMessageRow = {
      id: peerReplyId(id),
      kind: "reply",
      status: "stored",
      revision: 1,
      fromKey: row.toKey,
      fromName: row.toName,
      toKey: row.fromKey,
      toName: row.fromName,
      workspaceId: row.workspaceId,
      digest: "",
      chainId: row.chainId,
      chain: row.chain,
      depth: row.depth,
      subject: row.subject,
      text: settlement.text ?? "",
      ...(settlement.data ? { data: settlement.data } : {}),
      materials: settlement.materials ?? [],
      replyTo: id,
      outcome: settlement.outcome,
      ...(settlement.error ? { error: settlement.error } : {}),
      createdAt: now,
      updatedAt: now,
    }
    await db.peerMessages.bulkPut([request, reply])
    return { request, reply }
  })
}

/**
 * Drop what is past its keep: the content of settled messages after 14 days,
 * the rows after 90. Returns how many rows changed.
 */
export async function prunePeerMessages(now = Date.now()): Promise<number> {
  const db = getDb()
  return db.transaction("rw", db.peerMessages, async () => {
    const removed = await db.peerMessages
      .where("createdAt")
      .below(now - PEER_MESSAGE_RETENTION_MS)
      .filter((row) => !isOpenPeerRequest(row))
      .delete()
    const stale = await db.peerMessages
      .where("createdAt")
      .below(now - PEER_CONTENT_RETENTION_MS)
      .filter((row) => !row.contentPurgedAt && !isOpenPeerRequest(row))
      .toArray()
    for (const row of stale) {
      const { data: _data, ...rest } = row
      await db.peerMessages.put({
        ...rest,
        subject: "",
        text: "",
        materials: row.materials.map(({ content: _content, ...material }) => material),
        contentPurgedAt: now,
        updatedAt: now,
      })
    }
    return removed + stale.length
  })
}
