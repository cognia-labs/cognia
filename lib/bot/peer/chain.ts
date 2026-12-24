/**
 * Which exchange a run belongs to (ADR-0278).
 *
 * Read from the run's own ancestry, never from what a caller or a model says:
 * the Bots and Squads the run is part of, and the request that started them.
 * A message sent from the run carries on that exchange, so a chain cannot be
 * restarted by asking from one level further down.
 */

import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import { MAX_BOT_EVENT_DEPTH } from "@/lib/bot/events/provenance"
import { getPeerMessage, type PeerMessageRow, type PeerPartyKey } from "@/lib/db/peer-messages"
import { getDb } from "@/lib/db/schema"

import { PEER_DELEGATION_PREFIX } from "./contract"
import { botPartyKey, squadPartyKey } from "./parties"

export interface PeerChain {
  /** The Bot or Squad run the run is part of: who is sending, and the send's scope. */
  sender?: { key: PeerPartyKey; runId: string }
  /** The first message of the exchange, when the run was started by one. */
  chainId?: string
  /** Every party the run belongs to or was started through, the nearest last. */
  parties: PeerPartyKey[]
  /** What a message sent from this run would be: 1 for the first of a chain. */
  depth: number
}

const MAX_ANCESTRY = 64

async function squadOf(run: ExecutionRun): Promise<PeerPartyKey | undefined> {
  const team = await getDb().agentTeamRuns.get(run.sourceId)
  return team ? squadPartyKey(team.teamId) : undefined
}

export async function readPeerChain(runId: string): Promise<PeerChain> {
  const db = getDb()
  const nearestFirst: { key: PeerPartyKey; runId: string }[] = []
  let request: PeerMessageRow | undefined
  let botDepth = 0
  const visited = new Set<string>()
  for (let id: string | undefined = runId; id && visited.size < MAX_ANCESTRY;) {
    if (visited.has(id)) break
    visited.add(id)
    const run: ExecutionRun | undefined = await db.executionRuns.get(id)
    if (!run) break
    if (run.kind === "bot") {
      nearestFirst.push({ key: botPartyKey(run.sourceId), runId: run.id })
      const delivery = await db.botEventDeliveries.where("runId").equals(run.id).first()
      botDepth = Math.max(botDepth, delivery?.envelope.provenance.depth ?? 0)
    } else if (run.kind === "team") {
      const squad = await squadOf(run)
      if (squad) nearestFirst.push({ key: squad, runId: run.id })
    } else if (run.kind === "delegation" && run.sourceId.startsWith(PEER_DELEGATION_PREFIX)) {
      request = await getPeerMessage(run.sourceId.slice(PEER_DELEGATION_PREFIX.length))
      break
    }
    id = run.parentRunId
  }
  const [sender] = nearestFirst
  const parties = [...(request?.chain ?? []), ...nearestFirst.map(({ key }) => key).reverse()]
  return {
    ...(sender ? { sender } : {}),
    ...(request ? { chainId: request.chainId } : {}),
    parties: [...new Set(parties)],
    depth: Math.max(request?.depth ?? 0, botDepth) + 1,
  }
}

export type PeerChainRefusal = "loop" | "too_deep"

/** The same three levels an event chain may run (`MAX_BOT_EVENT_DEPTH`), and no way back. */
export function peerChainRefusal(chain: PeerChain, to: PeerPartyKey): PeerChainRefusal | undefined {
  if (chain.parties.includes(to)) return "loop"
  return chain.depth >= MAX_BOT_EVENT_DEPTH ? "too_deep" : undefined
}
