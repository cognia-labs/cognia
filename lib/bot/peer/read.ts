/**
 * What a party may read of its exchanges (ADR-0278), for an agent's tools and
 * a handler's `ctx.bots`. Somebody else's message reads the same as none.
 */

import type { BotPeerMessage } from "@cognia/plugin-contract/types/bot/api"
import type { BotEventEnvelopeV1 } from "@cognia/plugin-contract/types/bot/event"

import { buildBotEventEnvelope } from "@/lib/bot/events/envelope"
import {
  getPeerMessage,
  getPeerReply,
  listUnreadPeerNotices,
  markPeerMessagesRead,
  type PeerMaterial,
  type PeerMessageRow,
  type PeerPartyKey,
} from "@/lib/db/peer-messages"

import { PEER_REPLY_EVENT_TYPE } from "./contract"
import { botPartyKey } from "./parties"

/** A message this party sent or received. */
export async function getOwnPeerMessage(
  party: PeerPartyKey,
  id: string
): Promise<PeerMessageRow | undefined> {
  const row = await getPeerMessage(id)
  return row && (row.fromKey === party || row.toKey === party) ? row : undefined
}

const REQUEST_STATUS: Partial<Record<PeerMessageRow["status"], BotPeerMessage["status"]>> = {
  accepted: "waiting",
  awaiting_approval: "waiting",
  approved: "waiting",
  starting: "waiting",
}

const materialList = (materials: readonly PeerMaterial[]) =>
  materials.map(({ name, mimeType, bytes }) => ({ name, mimeType, bytes }))

/** A notice or request, with its answer, as a plugin reads it. */
export async function botPeerMessage(
  row: PeerMessageRow,
  reader: PeerPartyKey
): Promise<BotPeerMessage> {
  const reply = row.kind === "request" ? await getPeerReply(row.id) : undefined
  if (reply) await markPeerMessagesRead([reply.id], reader)
  return {
    id: row.id,
    kind: row.kind === "request" ? "request" : "notice",
    from: { id: row.fromKey, name: row.fromName },
    to: { id: row.toKey, name: row.toName },
    subject: row.subject,
    text: row.text,
    ...(row.data ? { data: row.data } : {}),
    materials: materialList(row.materials),
    status:
      row.kind === "request"
        ? (REQUEST_STATUS[row.status] ?? (row.status as BotPeerMessage["status"]))
        : row.readAt
          ? "read"
          : "stored",
    createdAt: row.createdAt,
    ...(reply
      ? {
          reply: {
            text: reply.text,
            ...(reply.error ? { error: reply.error } : {}),
            materials: materialList(reply.materials),
          },
        }
      : {}),
  }
}

/** The notices this party has not read yet. Reading them is their receipt. */
export async function takePeerNotices(
  party: PeerPartyKey,
  now = Date.now()
): Promise<PeerMessageRow[]> {
  const notices = await listUnreadPeerNotices(party)
  await markPeerMessagesRead(
    notices.map((row) => row.id),
    party,
    now
  )
  return notices.map((row) => ({ ...row, readAt: now }))
}

/**
 * One material by name: of the answer for the party that asked, else of the
 * message itself. Its `content` is gone once the message's text is.
 */
export async function findPeerMaterial(
  party: PeerPartyKey,
  id: string,
  name: string
): Promise<PeerMaterial | undefined> {
  const row = await getOwnPeerMessage(party, id)
  if (!row) return undefined
  const answer =
    row.kind === "request" && row.fromKey === party ? await getPeerReply(id) : undefined
  return [...(answer?.materials ?? []), ...row.materials].find((material) => material.name === name)
}

/**
 * The reply to `requestId` as the event a waiting handler resolves with, or
 * `undefined` while there is none, or when this Bot did not ask.
 */
export async function peerReplyEvent(
  requestId: string,
  installationId: string,
  now = Date.now()
): Promise<BotEventEnvelopeV1 | undefined> {
  const party = botPartyKey(installationId)
  const request = await getOwnPeerMessage(party, requestId)
  if (request?.kind !== "request" || request.fromKey !== party) return undefined
  const reply = await getPeerReply(requestId)
  if (!reply) return undefined
  await markPeerMessagesRead([reply.id], party, now)
  return buildBotEventEnvelope({
    source: "bot",
    sourceRecordId: reply.id,
    type: PEER_REPLY_EVENT_TYPE,
    installationId,
    triggerId: "",
    occurredAt: reply.createdAt,
    receivedAt: now,
    payload: {
      requestId,
      from: { key: reply.fromKey, name: reply.fromName },
      outcome: reply.outcome,
      text: reply.text,
      ...(reply.error ? { error: reply.error } : {}),
      materials: materialList(reply.materials),
    },
    actor: { kind: "bot", id: reply.fromKey, displayName: reply.fromName },
    resource: { kind: "peer_message", id: requestId },
    correlation: requestId,
    provenance: { selfProduced: true, depth: request.depth },
  })
}
