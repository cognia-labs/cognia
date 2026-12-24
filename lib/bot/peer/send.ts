/**
 * Sending one message from a Bot's or Squad's run to another (ADR-0278).
 *
 * The sender is whoever the calling run belongs to, read from the run's
 * ancestry; neither a model nor a plugin names it. Everything that can refuse
 * a message is decided before the row exists, except the consent and the
 * limits, which the inserting transaction reads again.
 *
 * What a run wrote travels redacted, and is refused when something personal is
 * still readable in it. A run that used somebody's personal credential sends
 * nothing: another party's model is outside that person's consent (ADR-0243).
 */

import { canonicalJson, sha256Hex } from "@cognia/agent"
import { gateValueForModel } from "@cognia/redact"
import type { BotPeerSendRefusal } from "@cognia/plugin-contract/types/bot/api"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import { recordPeerMessage, type PeerMaterial, type PeerMessageRow } from "@/lib/db/peer-messages"
import { getDb } from "@/lib/db/schema"

import { peerChainRefusal, readPeerChain } from "./chain"
import {
  PEER_DATA_MAX_BYTES,
  PEER_MATERIALS_MAX,
  PEER_MATERIALS_MAX_BYTES,
  PEER_REQUEST_DEFAULT_TTL_MS,
  PEER_REQUEST_MIN_TTL_MS,
  PEER_SEND_LIMITS,
  PEER_SUBJECT_MAX_CHARS,
  PEER_TEXT_MAX_CHARS,
} from "./contract"
import { listPeerContacts, listPeerParties, matchPeerParties, type PeerParty } from "./parties"

export interface PeerMaterialInput {
  name: string
  mimeType?: string
  content: string
}

export interface SendPeerMessageInput {
  /** The run that sends: an agent's turn, a handler Bot's run. */
  runId: string
  kind: "notice" | "request"
  /** The recipient's key. Left out, `need` picks one. */
  to?: string
  /** What the work needs; the best match among the parties it may contact takes it. */
  need?: string
  /** Names this message within the sender's run. Left out, its content does. */
  key?: string
  subject: string
  text: string
  data?: Record<string, unknown>
  materials?: readonly PeerMaterialInput[]
  /** How long a request waits to be started. */
  expiresInMs?: number
}

export type SendPeerMessageResult =
  | { ok: true; message: PeerMessageRow; duplicate: boolean }
  | { ok: false; reason: BotPeerSendRefusal }

const refuse = (reason: BotPeerSendRefusal): SendPeerMessageResult => ({ ok: false, reason })
const bytesOf = (text: string): number => new TextEncoder().encode(text).byteLength

/** Turn what an agent handed over into rows' materials, or say why not. */
export function peerMaterials(
  inputs: readonly PeerMaterialInput[]
): PeerMaterial[] | "invalid" | "too_large" {
  const materials = inputs.map(({ name, mimeType, content }) => ({
    name: name.trim(),
    mimeType: mimeType?.trim() || "text/plain",
    bytes: bytesOf(content),
    hash: sha256Hex(content),
    content,
  }))
  if (
    materials.some((material) => !material.name || material.name.length > 200) ||
    new Set(materials.map((material) => material.name)).size !== materials.length
  )
    return "invalid"
  return materials.length > PEER_MATERIALS_MAX ||
    materials.reduce((sum, material) => sum + material.bytes, 0) > PEER_MATERIALS_MAX_BYTES
    ? "too_large"
    : materials
}

/** Whether anything this run is part of used a person's own credential. */
async function usedPersonalCredential(runId: string): Promise<boolean> {
  const db = getDb()
  const visited = new Set<string>()
  for (let id: string | undefined = runId; id && !visited.has(id);) {
    visited.add(id)
    const run: ExecutionRun | undefined = await db.executionRuns.get(id)
    if (run?.personalMarks?.length) return true
    id = run?.parentRunId
  }
  return false
}

export interface SendPeerMessageDeps {
  listParties?: () => Promise<PeerParty[]>
  now?: () => number
}

async function pickRecipient(
  parties: readonly PeerParty[],
  sender: PeerParty,
  input: SendPeerMessageInput
): Promise<PeerParty | undefined> {
  if (input.to) return parties.find((party) => party.key === input.to)
  if (!input.need) return undefined
  const contacts = await listPeerContacts(sender.key, parties)
  return matchPeerParties(
    contacts
      .filter(({ accepts }) => input.kind === "notice" || accepts === "requests")
      .map(({ party }) => party)
      .filter((party) => input.kind === "notice" || party.takesRequests),
    input.need
  )[0]
}

export async function sendPeerMessage(
  input: SendPeerMessageInput,
  deps: SendPeerMessageDeps = {}
): Promise<SendPeerMessageResult> {
  const clock = deps.now ?? Date.now
  const now = clock()
  const subject = input.subject.trim()
  const text = input.text.trim()
  if (!subject || !text || (input.key !== undefined && !input.key.trim())) return refuse("invalid")
  if (subject.length > PEER_SUBJECT_MAX_CHARS || text.length > PEER_TEXT_MAX_CHARS)
    return refuse("too_large")
  if (input.data && bytesOf(JSON.stringify(input.data)) > PEER_DATA_MAX_BYTES)
    return refuse("too_large")
  const materials = peerMaterials(input.materials ?? [])
  if (typeof materials === "string") return refuse(materials)

  const chain = await readPeerChain(input.runId)
  if (!chain.sender) return refuse("not_a_party")
  const parties = await (deps.listParties ?? listPeerParties)()
  const sender = parties.find((party) => party.key === chain.sender!.key)
  if (!sender) return refuse("not_a_party")
  const recipient = await pickRecipient(parties, sender, input)
  if (!recipient) return refuse("unknown_recipient")
  if (recipient.workspaceId !== sender.workspaceId) return refuse("not_allowed")
  const refusal = peerChainRefusal(chain, recipient.key)
  if (refusal) return refuse(refusal)
  if (input.kind === "request" && !recipient.takesRequests) return refuse("unavailable")

  if (await usedPersonalCredential(input.runId)) return refuse("personal_data")
  const gated = gateValueForModel({ subject, text, ...(input.data ? { data: input.data } : {}) })
  const gatedMaterials = gateValueForModel(materials.map(({ content }) => content))
  if (!gated.ok || !gatedMaterials.ok) return refuse("personal_data")

  const content = {
    kind: input.kind,
    to: recipient.key,
    subject,
    text,
    data: input.data,
    materials,
  }
  const digest = sha256Hex(canonicalJson(JSON.parse(JSON.stringify(content))))
  const id = `peer_${sha256Hex(JSON.stringify([chain.sender.runId, input.key?.trim() ?? digest]))}`
  const row: PeerMessageRow = {
    id,
    kind: input.kind,
    status: input.kind === "request" ? "accepted" : "stored",
    revision: 1,
    fromKey: sender.key,
    fromName: sender.name,
    toKey: recipient.key,
    toName: recipient.name,
    workspaceId: sender.workspaceId,
    digest,
    chainId: chain.chainId ?? id,
    chain: chain.parties,
    depth: chain.depth,
    sourceRunId: chain.sender.runId,
    callerRunId: input.runId,
    ...gated.value,
    materials: materials.map((material, index) => {
      const redacted = gatedMaterials.value[index]!
      return { ...material, content: redacted, bytes: bytesOf(redacted), hash: sha256Hex(redacted) }
    }),
    ...(input.kind === "request"
      ? {
          expiresAt:
            now +
            Math.min(
              Math.max(input.expiresInMs ?? PEER_REQUEST_DEFAULT_TTL_MS, PEER_REQUEST_MIN_TTL_MS),
              PEER_REQUEST_DEFAULT_TTL_MS
            ),
        }
      : {}),
    createdAt: now,
    updatedAt: now,
  }
  const recorded = await recordPeerMessage(row, PEER_SEND_LIMITS)
  if ("refused" in recorded) return refuse(recorded.refused)
  if (recorded.row.kind === "request" && !recorded.duplicate) {
    // Placed at once rather than at the runner's next pass. That pass finds it
    // when this one fails.
    const { reconcilePeerRequests } = await import("./requests")
    void reconcilePeerRequests(clock).catch(() => undefined)
  }
  return { ok: true, message: recorded.row, duplicate: recorded.duplicate }
}
