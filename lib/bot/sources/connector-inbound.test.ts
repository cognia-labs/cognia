/** @jest-environment jsdom */

import "fake-indexeddb/auto"

import { installBot } from "@/lib/db/bot-installations"
import { listBotDeliveries, pruneSettledBotDeliveries } from "@/lib/db/bot-event-deliveries"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { __resetBotsForTesting, registerBot } from "@/lib/plugin/registries/bot-registry"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type {
  PluginBotDef,
  PluginBotTriggerDef,
} from "@cognia/plugin-contract/types/plugin/plugin-bot"

import {
  CONNECTOR_INBOUND_EVENT_TYPE,
  dispatchConnectorInboundToBots,
  resolveConnectorInboundBots,
} from "./connector-inbound"

const NOW = 1_700_000_000_000

function inbound(overrides: Partial<NormalizedInboundEvent> = {}): NormalizedInboundEvent {
  return {
    platform: "slack",
    adapterId: "adp_1",
    selfId: "bot_self",
    messageId: "m1",
    conversationRef: { platform: "slack", adapterId: "adp_1", chatId: "C1" },
    conversationKey: "slack:adp_1:C1",
    sender: {
      id: "pid_1",
      platform: "slack",
      adapterId: "adp_1",
      remoteUserId: "U123",
      displayName: "Ada",
    },
    channel: { kind: "group", id: "C1" },
    segments: [{ type: "text", text: "ship it" }],
    plainText: "ship it",
    mentions: { selfMentioned: true, users: [] },
    timestamp: NOW,
    raw: { enormous: "platform payload" },
    ...overrides,
  } as NormalizedInboundEvent
}

async function seedInstallation(
  trigger: PluginBotTriggerDef,
  overrides: { id?: string; adapterId?: string; workspaceId?: string } = {}
) {
  const id = overrides.id ?? "boti_1"
  registerBot(
    id,
    {
      id: `acme:${id}`,
      definition: {
        id,
        name: "Watcher",
        version: "1.0.0",
        executor: "handler",
        triggers: [trigger],
      } as PluginBotDef,
      handler: jest.fn(),
    },
    { pluginId: "acme" }
  )
  return installBot({
    id,
    definitionId: `acme:${id}`,
    definitionSource: "plugin",
    pinnedVersion: "1.0.0",
    scope: overrides.workspaceId
      ? { kind: "workspace", workspaceId: overrides.workspaceId }
      : { kind: "account" },
    ...(overrides.adapterId
      ? { credentialBindings: { chat: { adapterId: overrides.adapterId } } }
      : {}),
    now: NOW,
  })
}

beforeEach(async () => {
  __resetDbForTesting()
  __resetBotsForTesting()
  const db = getDb()
  await db.botInstallations.clear()
  await db.botEventDeliveries.clear()
}, 15_000)

describe("dispatchConnectorInboundToBots", () => {
  it("delivers to an interaction trigger", async () => {
    await seedInstallation({ id: "ask", kind: "interaction" })

    const result = await dispatchConnectorInboundToBots({ event: inbound() })

    expect(result.enqueued).toHaveLength(1)
    expect(result.enqueued[0]).toMatchObject({
      installationId: "boti_1",
      triggerId: "ask",
      source: "connector",
      type: CONNECTOR_INBOUND_EVENT_TYPE,
    })
  })

  it("offers a retried message to the named installations only", async () => {
    await seedInstallation({ id: "ask", kind: "interaction" }, { id: "boti_1" })
    await seedInstallation({ id: "ask", kind: "interaction" }, { id: "boti_2" })

    const result = await dispatchConnectorInboundToBots({
      event: inbound(),
      installationIds: ["boti_2"],
    })

    expect(result.enqueued.map((row) => row.installationId)).toEqual(["boti_2"])
  })

  it("matches a trigger that narrows by platform", async () => {
    await seedInstallation({ id: "ask", kind: "interaction", adapterTypes: ["slack"] })

    expect((await dispatchConnectorInboundToBots({ event: inbound() })).enqueued).toHaveLength(1)
  })

  it("does not deliver to a trigger narrowed to another platform", async () => {
    await seedInstallation({ id: "ask", kind: "interaction", adapterTypes: ["lark"] })

    expect((await dispatchConnectorInboundToBots({ event: inbound() })).enqueued).toEqual([])
  })

  it("does not deliver to a Bot bound to a different adapter instance", async () => {
    await seedInstallation({ id: "ask", kind: "interaction" }, { adapterId: "adp_other" })

    expect((await dispatchConnectorInboundToBots({ event: inbound() })).enqueued).toEqual([])
  })

  it("leaves an event trigger alone, because this is not its source", async () => {
    await seedInstallation({
      id: "opened",
      kind: "event",
      source: "integration",
      types: [CONNECTOR_INBOUND_EVENT_TYPE],
    })

    expect((await dispatchConnectorInboundToBots({ event: inbound() })).enqueued).toEqual([])
  })

  it("carries what the message says, and not the platform's raw payload", async () => {
    await seedInstallation({ id: "ask", kind: "interaction" })
    await dispatchConnectorInboundToBots({ event: inbound() })

    const [row] = await listBotDeliveries({ installationId: "boti_1" })
    expect(row.envelope.payload).toEqual({
      platform: "slack",
      conversationKey: "slack:adp_1:C1",
      messageId: "m1",
      plainText: "ship it",
      segments: [{ type: "text", text: "ship it" }],
      channelKind: "group",
      selfMentioned: true,
      conversationAddress: {
        conversationKey: "slack:adp_1:C1",
        platform: "slack",
        adapterId: "adp_1",
        scopeKind: "group",
        containerId: "C1",
      },
      // The sendable target this conversation had at ingress — what
      // `bindImPresentationForBotDelivery` turns into a run binding.
      deliveryTarget: {
        address: {
          conversationKey: "slack:adp_1:C1",
          platform: "slack",
          adapterId: "adp_1",
          scopeKind: "group",
          containerId: "C1",
        },
        conversationRef: { platform: "slack", adapterId: "adp_1", chatId: "C1" },
        sourceMessageId: "m1",
        refreshedAt: NOW,
      },
    })
    expect(JSON.stringify(row.envelope)).not.toContain("enormous")
  })

  it("names the sender without claiming they are a verified Cognia identity", async () => {
    await seedInstallation({ id: "ask", kind: "interaction" })
    await dispatchConnectorInboundToBots({ event: inbound() })

    const [row] = await listBotDeliveries({ installationId: "boti_1" })
    expect(row.envelope.actor).toEqual({ kind: "human", id: "U123", displayName: "Ada" })
    // An approval's actor scope is derived from `principalId`, so guessing one
    // here would widen who may tap Approve.
    expect(row.envelope.actor?.principalId).toBeUndefined()
  })

  it("passes an adapter-reported bot sender through as a bot", async () => {
    // Provenance only knows what Cognia produced. A sibling bot's message
    // arriving as `human` would be a loop it cannot see.
    await seedInstallation({ id: "ask", kind: "interaction" })
    await dispatchConnectorInboundToBots({
      event: inbound({
        sender: {
          id: "pid_2",
          platform: "slack",
          adapterId: "adp_1",
          remoteUserId: "B999",
          kind: "bot",
        },
      }),
    })

    const [row] = await listBotDeliveries({ installationId: "boti_1" })
    expect(row.envelope.actor?.kind).toBe("bot")
  })

  it("is idempotent for a redelivered message", async () => {
    await seedInstallation({ id: "ask", kind: "interaction" })
    await dispatchConnectorInboundToBots({ event: inbound() })
    await dispatchConnectorInboundToBots({ event: inbound() })

    expect(await listBotDeliveries({ installationId: "boti_1" })).toHaveLength(1)
  })

  it("keeps messages with the same number in two chats apart", async () => {
    // Telegram and others number messages per chat, so `m1` exists in each.
    await seedInstallation({ id: "ask", kind: "interaction" })
    await dispatchConnectorInboundToBots({ event: inbound() })
    await dispatchConnectorInboundToBots({
      event: inbound({ conversationKey: "slack:adp_1:C2", plainText: "and this one" }),
    })

    const rows = await listBotDeliveries({ installationId: "boti_1" })
    expect(
      rows.map((row) => (row.envelope.payload as { plainText: string }).plainText).sort()
    ).toEqual(["and this one", "ship it"])
  })

  it("fans one message out to every installation that wants it", async () => {
    await seedInstallation({ id: "ask", kind: "interaction" })
    await seedInstallation({ id: "ask", kind: "interaction" }, { id: "boti_2" })

    expect((await dispatchConnectorInboundToBots({ event: inbound() })).enqueued).toHaveLength(2)
  })
})

describe("a Bot installed for a workspace", () => {
  const chat = (id: string, projectId: string | undefined, updatedAt: number) =>
    getDb().sessions.put({
      id,
      title: id,
      createdAt: NOW,
      updatedAt,
      platformConversationKey: "slack:adp_1:C1",
      ...(projectId ? { projectId } : {}),
    } as never)
  const reached = async () =>
    (await dispatchConnectorInboundToBots({ event: inbound() })).enqueued.map(
      (row) => row.installationId
    )

  beforeEach(async () => {
    await getDb().sessions.clear()
    await getDb().conversationOverrides.clear()
    await seedInstallation({ id: "ask", kind: "interaction" })
    await seedInstallation(
      { id: "ask", kind: "interaction" },
      { id: "boti_ws1", workspaceId: "ws_1" }
    )
    await seedInstallation(
      { id: "ask", kind: "interaction" },
      { id: "boti_ws2", workspaceId: "ws_2" }
    )
  })

  it("hears the conversations of its workspace and no other's", async () => {
    await chat("s1", "ws_1", NOW)

    expect((await reached()).sort()).toEqual(["boti_1", "boti_ws1"])
    const [row] = await listBotDeliveries({ installationId: "boti_ws1" })
    expect(row.envelope.binding?.workspaceId).toBe("ws_1")
  })

  it("is told apart in advance, without handing the message to anyone", async () => {
    await chat("s1", "ws_1", NOW)

    const { recipients } = await resolveConnectorInboundBots({ event: inbound() })

    expect(Object.fromEntries(recipients.map((r) => [r.installationId, r.reason]))).toEqual({
      boti_1: undefined,
      boti_ws1: undefined,
      boti_ws2: "other_workspace",
    })
    expect(await getDb().botEventDeliveries.count()).toBe(0)
  })

  it("follows the chat the conversation is switched to", async () => {
    await chat("s1", "ws_1", NOW + 1)
    await chat("s2", "ws_2", NOW)
    await getDb().conversationOverrides.put({
      id: "o1",
      sessionId: "s1",
      activeSessionId: "s2",
      conversationKey: "slack:adp_1:C1",
      createdAt: NOW,
      updatedAt: NOW,
    })

    expect((await reached()).sort()).toEqual(["boti_1", "boti_ws2"])
  })

  it.each([
    ["has no chat yet", async () => {}],
    ["is in no workspace", () => chat("s1", undefined, NOW)],
  ])("does not hear a conversation that %s", async (_case, arrange) => {
    await arrange()

    expect(await reached()).toEqual(["boti_1"])
  })
})

it("starts a fresh retention window after delayed observer transfer while preserving acceptance", async () => {
  await seedInstallation({ id: "ask", kind: "interaction" })
  const acceptedAt = NOW + 1
  const resumedAt = NOW + 15 * 24 * 60 * 60 * 1000
  await dispatchConnectorInboundToBots({ event: inbound(), acceptedAt, now: resumedAt })
  await pruneSettledBotDeliveries(resumedAt + 1)
  const [delivery] = await listBotDeliveries({ installationId: "boti_1" })
  expect(delivery).toMatchObject({
    status: "pending",
    receivedAt: resumedAt,
    envelope: { receivedAt: acceptedAt },
  })
  await getDb().conversationOverrides.put({
    id: "cancel",
    sessionId: "s",
    conversationKey: inbound().conversationKey,
    automationCancelledBefore: acceptedAt + 1,
    createdAt: NOW,
    updatedAt: resumedAt,
  })
  const cancelled = await dispatchConnectorInboundToBots({
    event: inbound({ messageId: "old-acceptance" }),
    acceptedAt,
    now: resumedAt,
  })
  expect(cancelled.enqueued).toEqual([])
})
