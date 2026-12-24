"use client"

/**
 * One party's connections and its messages (ADR-0278), live.
 *
 * Parties come from three places: the installations are Dexie, the Squads a
 * store, and a plugin Bot's definition a registry the enabled plugins fill.
 * The last two are dependencies here because a live query sees only the first.
 *
 * Reads this Host's own tables, so it is for the shell that runs the parties.
 */

import { useCallback } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { listPeerParties, type PeerParty } from "@/lib/bot/peer/parties"
import {
  getPeerReply,
  isPeerRouteOpen,
  listPeerMessages,
  listPeerRoutes,
  writePeerRoute,
  type PeerMessageRow,
  type PeerPartyKey,
  type PeerRouteChange,
  type PeerRouteRow,
} from "@/lib/db/peer-messages"
import { usePluginStore } from "@/stores/plugin-runtime/plugin-store"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"

import { enabledPluginKey } from "./use-bot-installations"

/** `out`: this party contacts the other. `in`: the other contacts this one. */
export type PeerDirection = "out" | "in"

export interface PeerConnection {
  route: PeerRouteRow
  otherKey: PeerPartyKey
  /** Missing once the other party was deleted. */
  other?: PeerParty
  open: boolean
  /** Only one side allowed it so far, and it is this one. */
  waitsForOther: boolean
}

export interface PeerExchange {
  message: PeerMessageRow
  direction: PeerDirection
  reply?: PeerMessageRow
}

export interface PeerConnections {
  loading: boolean
  self?: PeerParty
  connections: Record<PeerDirection, PeerConnection[]>
  /** Whom a connection could still be made with, per direction. */
  candidates: Record<PeerDirection, PeerParty[]>
  exchanges: PeerExchange[]
  /** Change one direction's connection. The party on the page grants its own half. */
  change: (direction: PeerDirection, other: PeerPartyKey, change: PeerRouteChange) => Promise<void>
}

const EXCHANGES_SHOWN = 20
const NONE = { out: [], in: [] }

export function usePeerConnections(selfKey: PeerPartyKey): PeerConnections {
  const teams = useAgentTeamStore((state) => state.teams)
  const teammates = useAgentTeamStore((state) => state.teammates)
  const plugins = usePluginStore((state) => enabledPluginKey(state.plugins))
  const parties = useLiveQuery(() => listPeerParties(), [teams, teammates, plugins])
  const routes = useLiveQuery(() => listPeerRoutes(selfKey), [selfKey])
  const exchanges = useLiveQuery(async () => {
    const rows = (await listPeerMessages(selfKey, EXCHANGES_SHOWN * 2))
      // A reply is shown with the request it answers.
      .filter((row) => row.kind !== "reply")
      .slice(0, EXCHANGES_SHOWN)
    return Promise.all(
      rows.map(async (message): Promise<PeerExchange> => {
        const reply = message.kind === "request" ? await getPeerReply(message.id) : undefined
        return {
          message,
          direction: message.fromKey === selfKey ? "out" : "in",
          ...(reply ? { reply } : {}),
        }
      })
    )
  }, [selfKey])

  const self = parties?.find((party) => party.key === selfKey)
  const workspaceId = self?.workspaceId ?? ""
  const change = useCallback(
    async (direction: PeerDirection, other: PeerPartyKey, next: PeerRouteChange) => {
      const [fromKey, toKey] = direction === "out" ? [selfKey, other] : [other, selfKey]
      await writePeerRoute({ fromKey, toKey, workspaceId, change: next })
    },
    [selfKey, workspaceId]
  )

  if (!parties || !routes)
    return {
      loading: true,
      connections: NONE,
      candidates: NONE,
      exchanges: exchanges ?? [],
      change,
    }

  const side = (direction: PeerDirection): PeerConnection[] =>
    routes
      .filter((route) => (direction === "out" ? route.fromKey : route.toKey) === selfKey)
      .map((route) => {
        const otherKey = direction === "out" ? route.toKey : route.fromKey
        const other = parties.find((party) => party.key === otherKey)
        const own = direction === "out" ? route.sendAllowedAt : route.receiveAllowedAt
        const open = isPeerRouteOpen(route)
        return {
          route,
          otherKey,
          ...(other ? { other } : {}),
          open,
          waitsForOther: !open && own !== undefined,
        }
      })
      .sort((a, b) => (a.other?.name ?? "").localeCompare(b.other?.name ?? ""))
  const connections = { out: side("out"), in: side("in") }
  const free = (direction: PeerDirection) =>
    self
      ? parties.filter(
          (party) =>
            party.key !== selfKey &&
            party.workspaceId === self.workspaceId &&
            !connections[direction].some(({ otherKey }) => otherKey === party.key)
        )
      : []
  return {
    loading: false,
    ...(self ? { self } : {}),
    connections,
    candidates: { out: free("out"), in: free("in") },
    exchanges: exchanges ?? [],
    change,
  }
}
