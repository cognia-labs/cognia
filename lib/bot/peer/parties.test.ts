/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { installBot } from "@/lib/db/bot-installations"
import { writePeerRoute } from "@/lib/db/peer-messages"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { __resetBotsForTesting, registerBot } from "@/lib/plugin/registries/bot-registry"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import type { PluginBotDef } from "@cognia/plugin-contract/types/plugin/plugin-bot"

import { PEER_REQUEST_EVENT_TYPE, PEER_REQUEST_TRIGGER_ID } from "./contract"
import {
  findPeerContacts,
  listPeerContacts,
  listPeerParties,
  matchPeerParties,
  parsePeerPartyKey,
  peerRequestTriggerId,
  type PeerParty,
} from "./parties"

const definition = (patch: Partial<PluginBotDef>): PluginBotDef =>
  ({ id: "x", name: "X", version: "1.0.0", executor: "handler", triggers: [], ...patch }) as never

async function install(id: string, patch: Partial<PluginBotDef>) {
  const bot = definition({ id, ...patch })
  registerBot(id, { id: `acme:${id}`, definition: bot, handler: () => {} }, { pluginId: "acme" })
  return installBot({
    id,
    definitionId: `acme:${id}`,
    definitionSource: "plugin",
    pinnedVersion: "1.0.0",
    scope: { kind: "project", projectId: "w1" },
  })
}

beforeEach(async () => {
  __resetDbForTesting()
  __resetBotsForTesting()
  await Promise.all([getDb().botInstallations.clear(), getDb().peerRoutes.clear()])
  useAgentTeamStore.setState({ teams: {}, teammates: {} })
})

it("reads a party key and refuses anything else", () => {
  expect(parsePeerPartyKey("squad:a:b")).toEqual({ kind: "squad", id: "a:b" })
  for (const value of ["", "bot", "bot:", "user:1", ":x"])
    expect(parsePeerPartyKey(value)).toBeUndefined()
})

it("takes requests on an undeclared trigger, except for a handler, which must declare one", () => {
  expect(peerRequestTriggerId(definition({ executor: "agent-turn", prompt: "p" }) as never)).toBe(
    PEER_REQUEST_TRIGGER_ID
  )
  expect(peerRequestTriggerId(definition({}) as never)).toBeUndefined()
  expect(
    peerRequestTriggerId(
      definition({
        triggers: [{ id: "ask", kind: "event", source: "bot", types: [PEER_REQUEST_EVENT_TYPE] }],
      }) as never
    )
  ).toBe("ask")
})

it("lists the Bots and Squads of this Host with what they do", async () => {
  await install("b", { name: "Reviewer", description: "reviews code" })
  await install("remote", { name: "Remote" })
  await getDb().botInstallations.update("remote", { syncedFromHost: true })
  useAgentTeamStore.setState({
    teams: { s1: { id: "s1", name: "Builders", description: "builds", projectId: "w1" } },
    teammates: {
      m1: { id: "m1", teamId: "s1", name: "M", description: "writes code", config: {} },
      m2: { id: "m2", teamId: "s1", name: "N", specialization: "Rust", config: {} },
      other: { id: "o", teamId: "s2", name: "O", description: "elsewhere", config: {} },
    },
  } as never)
  expect(await listPeerParties()).toEqual([
    {
      key: "squad:s1",
      kind: "squad",
      id: "s1",
      name: "Builders",
      workspaceId: "w1",
      description: "builds",
      capabilities: ["writes code", "Rust"],
      takesRequests: true,
    },
    expect.objectContaining({
      key: "bot:b",
      name: "Reviewer",
      workspaceId: "w1",
      takesRequests: false,
    }),
  ])

  // Offered in the order of the need, and only as much as each can take now.
  for (const toKey of ["squad:s1", "bot:b"] as const)
    await writePeerRoute({
      fromKey: "squad:s2",
      toKey,
      workspaceId: "w1",
      change: { sendAllowed: true, receiveAllowed: true },
    })
  useAgentTeamStore.setState((state) => ({
    teams: { ...state.teams, s2: { id: "s2", name: "Askers", projectId: "w1" } as never },
  }))
  const seen = async (need?: string) =>
    (await findPeerContacts("squad:s2", need)).map(({ party, accepts }) => [party.key, accepts])
  expect(await seen()).toEqual([
    ["squad:s1", "requests"],
    ["bot:b", "notices"],
  ])
  expect(await seen("a reviewer")).toEqual([["bot:b", "notices"]])
  expect(await seen(" ")).toHaveLength(2)
})

describe("choosing among parties", () => {
  const party = (id: string, patch: Partial<PeerParty> = {}): PeerParty => ({
    key: `bot:${id}`,
    kind: "bot",
    id,
    name: id,
    workspaceId: "w1",
    description: "",
    capabilities: [],
    takesRequests: true,
    ...patch,
  })

  it("ranks by how much of the need is covered, in either language", () => {
    const parties = [
      party("legal", { description: "Contract and licence review" }),
      party("review", { description: "Code review", capabilities: ["Rust code"] }),
      party("cn", { description: "负责安全审计和漏洞排查" }),
    ]
    expect(matchPeerParties(parties, "review the Rust code").map(({ id }) => id)).toEqual([
      "review",
      "legal",
    ])
    expect(matchPeerParties(parties, "安全审计").map(({ id }) => id)).toEqual(["cn"])
    expect(matchPeerParties(parties, "cooking")).toEqual([])
    expect(matchPeerParties(parties, " ")).toEqual([])
  })

  it("contacts only across an open route, to a party of the same workspace", async () => {
    const both = { sendAllowed: true, receiveAllowed: true }
    const route = (toKey: `bot:${string}`, change = both as object) =>
      writePeerRoute({ fromKey: "bot:a", toKey, workspaceId: "w1", change })
    await route("bot:open")
    await route("bot:half", { sendAllowed: true })
    await route("bot:moved")
    await route("bot:gone")
    await writePeerRoute({ fromKey: "bot:in", toKey: "bot:a", workspaceId: "w1", change: both })
    const contacts = await listPeerContacts("bot:a", [
      party("a"),
      party("open"),
      party("half"),
      party("moved", { workspaceId: "w2" }),
      party("in"),
    ])
    expect(contacts).toEqual([
      { party: expect.objectContaining({ id: "open" }), accepts: "requests", start: "ask" },
    ])
  })
})
