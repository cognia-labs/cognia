/**
 * Who can take part in directed messages (ADR-0278): the Bots installed here
 * and the Squads kept here, under one key each, with what they say they do.
 *
 * Only parties of one workspace may be connected. A workspace id is a project
 * id everywhere, so a Bot scoped to a project and a Squad kept in it meet.
 */

import { tokenizeMultilingual } from "@cognia/rag/cjk-tokenizer"
import type { AgentTeam, AgentTeammate } from "@cognia/plugin-contract/types/agent/agent-team"

import { isRunnableBot, resolveInstalledBot, type InstalledBot } from "@/lib/bot/installed-bot"
import { botInstallationWorkspaceId, listBotInstallations } from "@/lib/db/bot-installations"
import type { BotInstallationRow } from "@/lib/db/bot-types"
import {
  isPeerRouteOpen,
  listPeerRoutes,
  type PeerPartyKey,
  type PeerPartyKind,
  type PeerRouteAccepts,
  type PeerRouteStart,
} from "@/lib/db/peer-messages"

import { PEER_REQUEST_EVENT_TYPE, PEER_REQUEST_TRIGGER_ID } from "./contract"

export interface PeerParty {
  key: PeerPartyKey
  kind: PeerPartyKind
  /** The installation or Squad id. */
  id: string
  name: string
  workspaceId: string
  /** What it says it does, in its own words. */
  description: string
  /** What it is good at: member roles, a Bot's kind of work. */
  capabilities: string[]
  /** It can run a request here. A Bot switched off, or with no way to take one, cannot. */
  takesRequests: boolean
}

export function botPartyKey(installationId: string): PeerPartyKey {
  return `bot:${installationId}`
}

export function squadPartyKey(teamId: string): PeerPartyKey {
  return `squad:${teamId}`
}

export function parsePeerPartyKey(value: string): { kind: PeerPartyKind; id: string } | undefined {
  const separator = value.indexOf(":")
  const kind = value.slice(0, separator)
  const id = value.slice(separator + 1)
  return (kind === "bot" || kind === "squad") && id ? { kind, id } : undefined
}

/**
 * The trigger a request to this Bot runs under, or `undefined` when it has
 * none. A handler is code that switches on the event it is given, so it only
 * receives requests it declared a `bot` trigger for.
 */
export function peerRequestTriggerId(definition: InstalledBot["definition"]): string | undefined {
  if (definition.executor !== "handler") return PEER_REQUEST_TRIGGER_ID
  return definition.triggers.find(
    (trigger) =>
      trigger.kind === "event" &&
      trigger.source === "bot" &&
      trigger.types.includes(PEER_REQUEST_EVENT_TYPE)
  )?.id
}

function botParty(installation: BotInstallationRow, resolved: InstalledBot | null): PeerParty {
  return {
    key: botPartyKey(installation.id),
    kind: "bot",
    id: installation.id,
    name: resolved?.definition.name ?? installation.definitionId,
    workspaceId: botInstallationWorkspaceId(installation) ?? "",
    description: resolved?.definition.description ?? "",
    capabilities: resolved ? [resolved.definition.executor] : [],
    takesRequests: Boolean(
      resolved && isRunnableBot(resolved) && peerRequestTriggerId(resolved.definition)
    ),
  }
}

function squadParty(team: AgentTeam, members: readonly AgentTeammate[]): PeerParty {
  const capabilities = members.flatMap((member) =>
    [member.specialization ?? member.config?.specialization, member.description].filter(
      (value): value is string => Boolean(value?.trim())
    )
  )
  return {
    key: squadPartyKey(team.id),
    kind: "squad",
    id: team.id,
    name: team.name,
    workspaceId: team.projectId ?? "",
    description: team.description ?? "",
    capabilities: [...new Set(capabilities)],
    takesRequests: members.length > 0,
  }
}

/** Every Bot and Squad of this Host, by name. A mirrored Bot belongs to another Host. */
export async function listPeerParties(): Promise<PeerParty[]> {
  const [{ useAgentTeamStore }, installations] = await Promise.all([
    import("@/stores/squads/agent-team-store/store"),
    listBotInstallations(),
  ])
  const { teams, teammates } = useAgentTeamStore.getState()
  const members = Object.values(teammates)
  const bots = await Promise.all(
    installations
      .filter((installation) => !installation.syncedFromHost)
      .map(async (installation) => botParty(installation, await resolveInstalledBot(installation)))
  )
  const squads = Object.values(teams).map((team) =>
    squadParty(
      team,
      members.filter((member) => member.teamId === team.id)
    )
  )
  return [...bots, ...squads].sort(
    (a, b) => a.name.localeCompare(b.name) || a.key.localeCompare(b.key)
  )
}

/** Order parties by how much of `need` they cover; the ones that cover none are left out. */
export function matchPeerParties(parties: readonly PeerParty[], need: string): PeerParty[] {
  const wanted = new Set(tokenizeMultilingual(need))
  if (wanted.size === 0) return []
  return parties
    .map((party) => {
      const offered = new Set(
        tokenizeMultilingual([party.name, party.description, ...party.capabilities].join("\n"))
      )
      return { party, covered: [...wanted].filter((token) => offered.has(token)).length }
    })
    .filter(({ covered }) => covered > 0)
    .sort((a, b) => b.covered - a.covered || a.party.name.localeCompare(b.party.name))
    .map(({ party }) => party)
}

export interface PeerContact {
  party: PeerParty
  accepts: PeerRouteAccepts
  start: PeerRouteStart
}

/** Whom one party may contact now, in the order of `parties`: open routes within its workspace. */
export async function listPeerContacts(
  from: PeerPartyKey,
  parties: readonly PeerParty[]
): Promise<PeerContact[]> {
  const routes = new Map(
    (await listPeerRoutes(from))
      .filter((route) => route.fromKey === from && isPeerRouteOpen(route))
      .map((route) => [route.toKey, route])
  )
  const workspaceId = parties.find((party) => party.key === from)?.workspaceId
  return parties.flatMap((party) => {
    const route = routes.get(party.key)
    return route && party.workspaceId === workspaceId
      ? [{ party, accepts: route.accepts, start: route.start }]
      : []
  })
}

/**
 * Whom one party may contact now, the best match for `need` first, and what
 * each takes at this moment: a party that cannot run anything still reads.
 */
export async function findPeerContacts(
  from: PeerPartyKey,
  need?: string
): Promise<{ party: PeerParty; accepts: PeerRouteAccepts }[]> {
  const contacts = await listPeerContacts(from, await listPeerParties())
  const parties = contacts.map(({ party }) => party)
  return (need?.trim() ? matchPeerParties(parties, need) : parties).map((party) => ({
    party,
    accepts: party.takesRequests
      ? contacts.find((contact) => contact.party === party)!.accepts
      : "notices",
  }))
}
