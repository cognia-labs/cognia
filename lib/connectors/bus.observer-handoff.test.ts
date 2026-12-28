/** @jest-environment jsdom */
/**
 * What a message's observers (workflow triggers and Bots) are handed, and when:
 * the durable record decides at the moment of hand-off, and stays owed to
 * exactly the ones that do not have the message yet.
 */

import { waitFor } from "@testing-library/react"

import {
  createAdapterInstance,
  turnOnAdapterInstance,
  updateAdapterInstance,
} from "@/lib/db/adapter-instances"
import {
  listPendingConnectorAutomationFanOuts,
  sweepTerminalConnectorInboundJobs,
} from "@/lib/db/connector-inbound-jobs"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"
import { upsertByConversationKey } from "@/lib/db/conversation-overrides"
import { getDb } from "@/lib/db/schema"
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { _seedTriggerSubscriptionsForTest } from "@/lib/workflow/runtime/trigger-subscriptions"
import type {
  NormalizedInboundEvent,
  PlatformAdapter,
} from "@cognia/plugin-contract/types/connectors/index"

import { createTelegramAdapter } from "./adapters/telegram"
import { parseTelegramReactions, parseTelegramUpdate } from "./adapters/telegram/parse"
import { getBus, __resetBusForTesting } from "./bus"
import { __resetPruneCounterForTesting } from "./dedup"
import { captureSystemDeliveryContext } from "./event-context"

type Dispatched = { workflowId: string; occurrenceKey: string; payload: NormalizedInboundEvent }
const dispatchTrigger = jest.fn<
  Promise<unknown>,
  [Dispatched, { onAdmitted?: (receipt: unknown) => void } | undefined]
>()
jest.mock("@/lib/workflow/runtime/trigger-bridge", () => ({
  __esModule: true,
  dispatchTrigger: (...args: Parameters<typeof dispatchTrigger>) => dispatchTrigger(...args),
}))

const toBots = jest.fn()
jest.mock("@/lib/bot/sources/connector-inbound", () => ({
  dispatchConnectorInboundToBots: (input: unknown) => toBots(input),
}))

const http = jest.fn()
jest.mock("@/lib/connectors/tauri/commands", () => ({
  ...jest.requireActual("@/lib/connectors/tauri/commands"),
  connectorsHttpRequest: (request: unknown) => http(request),
}))

const fixture = createRecreatedDbTestFixture({ seeded: false })
beforeAll(fixture.initialize)
afterAll(fixture.dispose)
beforeEach(async () => {
  __resetBusForTesting()
  await fixture.restore()
  __resetPruneCounterForTesting()
  dispatchTrigger.mockReset().mockResolvedValue(undefined)
  toBots
    .mockReset()
    .mockResolvedValue({ enqueued: [], rejected: [], unresolved: [], retryable: [] })
  http.mockReset()
  workflow("wf", {}, "trigger.connector.inbound")
})

/** Moves the clock past the wait after a failed start. */
function retryIsDue(): void {
  const real = Date.now
  jest.spyOn(Date, "now").mockImplementation(() => real() + 10_000)
}
afterEach(() => {
  jest.restoreAllMocks()
})

function workflow(
  id: string,
  params: Record<string, unknown>,
  type: "trigger.connector.inbound" | "trigger.connector.system"
): void {
  _seedTriggerSubscriptionsForTest([{ id, nodes: [{ id: "n", type, data: { params } }] } as never])
}

function stubAdapter(id: string): PlatformAdapter {
  return {
    id,
    meta: {
      type: "telegram",
      displayName: id,
      version: "1.0.0",
      capabilities: [],
      transportModes: ["stub"],
      configSchema: {},
    },
    start: async () => undefined,
    stop: async () => undefined,
    health: () => ({ state: "running" }),
    send: async () => ({ ok: true }),
  } as unknown as PlatformAdapter
}

async function bot(patch: Partial<AdapterInstanceRow> = {}): Promise<string> {
  const row = await createAdapterInstance({
    type: "telegram",
    displayName: "Bot",
    enabled: true,
    transportMode: "stub",
    settings: {},
    credentialsRef: { keyringService: "test", accounts: [] },
    trigger: {
      rules: [{ kind: "private-default" }],
      blockers: [],
      storeUnmatchedInDraftMode: false,
    },
    defaultMode: "auto",
    ...patch,
  })
  getBus().registerAdapter(stubAdapter(row.id))
  return row.id
}

let updateId = 0
/** A private message as Telegram sends it, through the real parser. */
function message(adapterId: string, id: number, text: string, chat = 100, edited = false) {
  const wire = {
    message_id: id,
    from: { id: chat, first_name: "Alice" },
    chat: { id: chat, type: "private" as const },
    date: Math.floor(Date.now() / 1000),
    text,
  }
  updateId += 1
  return parseTelegramUpdate(adapterId, "999", {
    update_id: updateId,
    ...(edited ? { edited_message: { ...wire, edit_date: wire.date + 1 } } : { message: wire }),
  })!
}

function recall(event: NormalizedInboundEvent): NormalizedInboundEvent {
  return {
    ...event,
    kind: "delete",
    messageId: `recall-${event.messageId}`,
    replacesMessageId: event.messageId,
    segments: [],
    plainText: "",
  }
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

const handed = () => dispatchTrigger.mock.calls.map(([input]) => input.payload.plainText)
const receiptOf = async (event: NormalizedInboundEvent) =>
  (await getDb().connectorInboundJobs.toArray()).find(
    (job) => job.sourceMessageId === event.messageId
  )?.automationFanOut

describe("recalled and edited messages", () => {
  it("never hands over a message recalled while it waited in the queue", async () => {
    const adapterId = await bot()
    const held = gate()
    dispatchTrigger.mockImplementationOnce(() => held.promise)
    const first = message(adapterId, 1, "first")
    const second = message(adapterId, 2, "second")
    await getBus().dispatchInboundFull(first)
    await waitFor(() => expect(handed()).toEqual(["first"]))
    await getBus().dispatchInboundFull(second)
    await getBus().dispatchInboundFull(recall(second))
    held.open()
    await getBus().flushInboundTurns()

    expect(handed()).toEqual(["first"])
    expect(toBots).toHaveBeenCalledTimes(1)
    expect(await receiptOf(second)).toMatchObject({ state: "settled", cancelled: true })
    expect(await listPendingConnectorAutomationFanOuts()).toEqual([])
  })

  it("keeps what a message started when its recall comes after the hand-off", async () => {
    const adapterId = await bot()
    const held = gate()
    dispatchTrigger.mockImplementationOnce(() => held.promise)
    const event = message(adapterId, 1, "act on this")
    await getBus().dispatchInboundFull(event)
    await waitFor(() => expect(handed()).toEqual(["act on this"]))
    await getBus().dispatchInboundFull(recall(event))
    held.open()
    await getBus().flushInboundTurns()

    const receipt = await receiptOf(event)
    expect(receipt).toMatchObject({ state: "settled", handedOffAt: expect.any(Number) })
    expect(receipt?.cancelled).toBeUndefined()
    expect(handed()).toEqual(["act on this"])
  })

  it("hands nothing over after a restart for a message recalled before it, and lets it expire", async () => {
    const adapterId = await bot()
    const held = gate()
    dispatchTrigger.mockImplementationOnce(() => held.promise)
    await getBus().dispatchInboundFull(message(adapterId, 1, "first"))
    await waitFor(() => expect(handed()).toEqual(["first"]))
    const second = message(adapterId, 2, "second")
    await getBus().dispatchInboundFull(second)
    await getBus().dispatchInboundFull(recall(second))

    __resetBusForTesting()
    getBus().registerAdapter(stubAdapter(adapterId))
    await getBus().resumeDurableInboundJobs()
    await getBus().flushInboundTurns()
    // The first was in the middle of its hand-off, so it is offered again.
    expect(handed()).toEqual(["first", "first"])
    expect(await listPendingConnectorAutomationFanOuts()).toEqual([])
    await sweepTerminalConnectorInboundJobs({ now: Date.now() + 40 * 24 * 3_600_000 })
    expect(await receiptOf(second)).toBeUndefined()
    held.open()
  })

  it("hands over the edited text of a message that was still waiting", async () => {
    const adapterId = await bot()
    const held = gate()
    dispatchTrigger.mockImplementationOnce(() => held.promise)
    await getBus().dispatchInboundFull(message(adapterId, 1, "first"))
    await waitFor(() => expect(handed()).toEqual(["first"]))
    await getBus().dispatchInboundFull(message(adapterId, 2, "befor"))
    await getBus().dispatchInboundFull(message(adapterId, 2, "after", 100, true))
    held.open()
    await getBus().flushInboundTurns()
    expect(handed()).toEqual(["first", "after"])
    expect(toBots.mock.calls.map(([input]) => input.event.plainText)).toEqual(["first", "after"])
  })
})

describe("workflows published after a message", () => {
  const seed = (...ids: string[]) =>
    _seedTriggerSubscriptionsForTest(
      ids.map(
        (id) =>
          ({
            id,
            nodes: [{ id: "n", type: "trigger.connector.inbound", data: { params: {} } }],
          }) as never
      )
    )
  const taken = () =>
    dispatchTrigger.mock.calls.map(([input]) => [input.workflowId, input.payload.plainText])

  it("do not take it when its hand-off is retried", async () => {
    const adapterId = await bot()
    dispatchTrigger.mockRejectedValueOnce(new Error("admission unavailable"))
    const old = message(adapterId, 1, "old")
    await getBus().dispatchInboundFull(old)
    await getBus().flushInboundTurns()
    expect(await receiptOf(old)).toMatchObject({ state: "pending", workflowTriggers: ["wf:n"] })

    seed("wf", "wf_new")
    retryIsDue()
    await getBus().resumeAutomationFanOuts()
    await getBus().dispatchInboundFull(message(adapterId, 2, "new"))
    await getBus().flushInboundTurns()
    expect(taken()).toEqual([
      ["wf", "old"],
      ["wf", "old"],
      ["wf", "new"],
      ["wf_new", "new"],
    ])
  })

  it("do not take it when they appear while it waits in the queue", async () => {
    const adapterId = await bot()
    const held = gate()
    dispatchTrigger.mockImplementationOnce(() => held.promise)
    await getBus().dispatchInboundFull(message(adapterId, 1, "first"))
    await waitFor(() => expect(handed()).toEqual(["first"]))
    await getBus().dispatchInboundFull(message(adapterId, 2, "second"))
    seed("wf", "wf_new")
    held.open()
    await getBus().flushInboundTurns()
    expect(taken()).toEqual([
      ["wf", "first"],
      ["wf", "second"],
    ])
  })

  it("leaves out one that was unpublished before the retry", async () => {
    const adapterId = await bot()
    dispatchTrigger.mockRejectedValueOnce(new Error("admission unavailable"))
    const old = message(adapterId, 1, "old")
    await getBus().dispatchInboundFull(old)
    await getBus().flushInboundTurns()
    seed("wf_new")
    retryIsDue()
    await getBus().resumeAutomationFanOuts()
    await getBus().flushInboundTurns()
    expect(taken()).toEqual([["wf", "old"]])
    expect(await receiptOf(old)).toMatchObject({ state: "settled" })
  })
})

describe("a connection that is turned off", () => {
  /** Two messages, the second still waiting for the first one's workflow when the switch flips. */
  async function turnedOffWithOneWaiting() {
    const adapterId = await bot()
    const held = gate()
    dispatchTrigger.mockImplementationOnce(() => held.promise)
    await getBus().dispatchInboundFull(message(adapterId, 1, "first"))
    await waitFor(() => expect(handed()).toEqual(["first"]))
    const second = message(adapterId, 2, "second")
    await getBus().dispatchInboundFull(second)
    await updateAdapterInstance(adapterId, { enabled: false })
    held.open()
    await getBus().flushInboundTurns()
    expect(handed()).toEqual(["first"])
    expect(toBots).toHaveBeenCalledTimes(1)
    expect(await receiptOf(second)).toMatchObject({ state: "pending" })
    return { adapterId, second }
  }

  it("hands waiting messages to nobody, and to everybody once a person continues", async () => {
    const { adapterId, second } = await turnedOffWithOneWaiting()

    // Something else turns it on: that decides nothing about the old messages.
    await updateAdapterInstance(adapterId, { enabled: true })
    await getBus().resumeAutomationFanOuts()
    await getBus().dispatchInboundFull(message(adapterId, 3, "after"))
    await getBus().flushInboundTurns()
    expect(handed()).toEqual(["first", "after"])

    await turnOnAdapterInstance(adapterId, "continue")
    await getBus().resumeAutomationFanOuts()
    await getBus().flushInboundTurns()
    expect(handed()).toEqual(["first", "after", "second"])
    expect(await receiptOf(second)).toMatchObject({ state: "settled" })
  })

  it("settles them without a hand-off once a person keeps them as a record", async () => {
    const { adapterId, second } = await turnedOffWithOneWaiting()
    await turnOnAdapterInstance(adapterId, "record")
    await getBus().resumeAutomationFanOuts()
    await getBus().flushInboundTurns()
    expect(handed()).toEqual(["first"])
    expect(toBots).toHaveBeenCalledTimes(1)
    expect(await receiptOf(second)).toMatchObject({ state: "settled" })
  })
})

describe("Bots that are not registered yet", () => {
  it("offers the message again to the late Bot only, and once", async () => {
    const adapterId = await bot()
    toBots.mockResolvedValueOnce({ retryable: ["late"] })
    const event = message(adapterId, 1, "hello")
    await getBus().dispatchInboundFull(event)
    await getBus().flushInboundTurns()
    expect(await receiptOf(event)).toMatchObject({
      state: "pending",
      taken: { workflows: true },
      retryInstallationIds: ["late"],
    })

    // Not before its time: a wake right away asks nobody.
    await getBus().resumeAutomationFanOuts()
    await getBus().flushInboundTurns()
    expect(toBots).toHaveBeenCalledTimes(1)

    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000)
    try {
      await getBus().resumeAutomationFanOuts()
      await getBus().flushInboundTurns()
    } finally {
      clock.mockRestore()
    }
    expect(toBots).toHaveBeenCalledTimes(2)
    expect(toBots.mock.calls[1][0]).toMatchObject({ installationIds: ["late"] })
    expect(handed()).toEqual(["hello"])
    expect(await receiptOf(event)).toMatchObject({ state: "settled" })
  })

  it("does not ask the Bots again when only a workflow is owed the message", async () => {
    const adapterId = await bot()
    dispatchTrigger.mockRejectedValueOnce(new Error("admission unavailable"))
    const event = message(adapterId, 1, "hello")
    await getBus().dispatchInboundFull(event)
    await getBus().flushInboundTurns()
    retryIsDue()
    await getBus().resumeAutomationFanOuts()
    await getBus().flushInboundTurns()
    expect(handed()).toEqual(["hello", "hello"])
    expect(toBots).toHaveBeenCalledTimes(1)
    expect(await receiptOf(event)).toMatchObject({ state: "settled" })
  })

  it("finishes at once when nobody listens", async () => {
    const adapterId = await bot()
    _seedTriggerSubscriptionsForTest([])
    const event = message(adapterId, 1, "hello")
    await getBus().dispatchInboundFull(event)
    await getBus().flushInboundTurns()
    expect(await receiptOf(event)).toMatchObject({ state: "settled" })
  })

  it("stops waiting for a Bot that never registers, and says so", async () => {
    const adapterId = await bot()
    toBots.mockResolvedValue({ retryable: ["gone"] })
    const event = message(adapterId, 1, "hello")
    await getBus().dispatchInboundFull(event)
    await getBus().flushInboundTurns()
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 24 * 3_600_000)
    try {
      await getBus().resumeAutomationFanOuts()
      await getBus().flushInboundTurns()
    } finally {
      clock.mockRestore()
    }
    expect(await receiptOf(event)).toMatchObject({ state: "settled" })
    expect(
      (await getDb().connectorAudit.toArray()).find((row) => row.reason === "bot_never_registered")
        ?.fields
    ).toMatchObject({ installationIds: ["gone"] })
  })
})

it("merges wakes that arrive while a pass is reading", async () => {
  const adapterId = await bot()
  let passes = 0
  const wake = () =>
    getBus().resumeAutomationFanOuts(async (id) => {
      passes += 1
      return id === adapterId
    })
  await Promise.all(Array.from({ length: 20 }, wake))
  expect(passes).toBe(2)
})

describe("system events", () => {
  const gesture = (adapterId: string, patch: Partial<NormalizedInboundEvent> = {}) =>
    ({
      ...message(adapterId, 50, ""),
      messageId: "gesture",
      kind: "system",
      systemKind: "poke",
      segments: [],
      originEventId: "evt-1",
      ...patch,
    }) as NormalizedInboundEvent

  it("frees the transport and later messages while its workflow waits for a person", async () => {
    const adapterId = await bot()
    workflow("wf", {}, "trigger.connector.system")
    getBus().routeHandler = jest.fn(async () => undefined)
    const person = gate()
    dispatchTrigger.mockImplementation(async (_event, options) => {
      options?.onAdmitted?.({ kind: "run", runId: "run" })
      await person.promise
    })
    await getBus().dispatchInboundFull(gesture(adapterId))
    await getBus().dispatchInboundFull(gesture(adapterId, { originEventId: "evt-2" }))
    await getBus().dispatchInboundFull(message(adapterId, 51, "next"))
    await getBus().flushInboundTurns()
    // Both runs are admitted and still waiting, and nothing waits for them.
    expect(dispatchTrigger.mock.calls.map(([input]) => input.occurrenceKey)).toEqual([
      "system:telegram:999:evt-1",
      "system:telegram:999:evt-2",
    ])
    expect(getBus().routeHandler).toHaveBeenCalledTimes(1)
    expect(await listPendingConnectorAutomationFanOuts()).toEqual([])
    person.open()
  })

  it("still owes the event when the host stopped right after taking it", async () => {
    const adapterId = await bot()
    workflow("wf", {}, "trigger.connector.system")
    const event = gesture(adapterId)
    await expect(captureSystemDeliveryContext(event)).resolves.toMatchObject({ accepted: true })
    expect(dispatchTrigger).not.toHaveBeenCalled()

    __resetBusForTesting()
    getBus().registerAdapter(stubAdapter(adapterId))
    // The platform sends it again as well; it is one occurrence either way.
    await getBus().dispatchInboundFull(event)
    await getBus().resumeAutomationFanOuts()
    await getBus().flushInboundTurns()
    expect(dispatchTrigger).toHaveBeenCalledTimes(1)
    expect(await listPendingConnectorAutomationFanOuts()).toEqual([])
  })

  it("retries a gesture without a platform id as the same occurrence", async () => {
    const adapterId = await bot()
    workflow("wf", {}, "trigger.connector.system")
    dispatchTrigger.mockRejectedValueOnce(new Error("admission unavailable"))
    await getBus().dispatchInboundFull(gesture(adapterId, { originEventId: undefined }))
    await getBus().flushInboundTurns()
    retryIsDue()
    await getBus().resumeAutomationFanOuts()
    await getBus().flushInboundTurns()
    const keys = dispatchTrigger.mock.calls.map(([input]) => input.occurrenceKey)
    expect(keys).toHaveLength(2)
    expect(new Set(keys).size).toBe(1)
  })
})

describe("reactions to the bot's own Telegram messages", () => {
  const CHAT = -100
  const reactions = (adapterId: string, chat: number, id: number, update_id: number) =>
    parseTelegramReactions(adapterId, "999", {
      update_id,
      message_reaction: {
        chat: { id: chat, type: "supergroup", title: "Team" },
        message_id: id,
        user: { id: 7, first_name: "Bob" },
        date: Math.floor(Date.now() / 1000),
        old_reaction: [{ type: "emoji", emoji: "👀" }],
        new_reaction: [{ type: "emoji", emoji: "👍" }],
      },
    })

  async function sentMessage(threadId?: string): Promise<string> {
    const adapterId = await bot()
    getBus().registerAdapter(
      createTelegramAdapter({
        id: adapterId,
        displayName: "Bot",
        transport: "webhook",
        botToken: async () => "token",
        selfId: "999",
      })
    )
    http.mockResolvedValue({
      status: 200,
      headers: {},
      body: JSON.stringify({ ok: true, result: { message_id: 42 } }),
    })
    const conversationKey = `telegram:${adapterId}:${CHAT}${threadId ? `:${threadId}` : ""}`
    const result = await getBus().sendOutbound(adapterId, {
      conversationRef: { platform: "telegram", adapterId, chatId: String(CHAT) },
      deliveryTarget: { address: { conversationKey, containerId: String(CHAT) } },
      segments: [{ type: "text", text: "done" }],
      metadata: { idempotencyKey: "k" },
    } as never)
    expect(result).toMatchObject({ ok: true, platformMessageId: `${CHAT}:42` })
    workflow("mine", { targetSelfOnly: true }, "trigger.connector.system")
    return adapterId
  }

  it.each([undefined, "7"])("fires for its own message only (topic %s)", async (threadId) => {
    const adapterId = await sentMessage(threadId)
    for (const event of [
      ...reactions(adapterId, CHAT, 42, 1),
      // The same number in another chat, and somebody else's message in this one.
      ...reactions(adapterId, -200, 42, 2),
      ...reactions(adapterId, CHAT, 43, 3),
    ])
      await getBus().dispatchInboundFull(event)
    await getBus().flushInboundTurns()
    expect(
      dispatchTrigger.mock.calls.map(([input]) => [
        input.payload.systemKind,
        input.payload.conversationKey,
        input.payload.replacesMessageId,
      ])
    ).toEqual([
      ["reaction_removed", `telegram:${adapterId}:${CHAT}`, "42"],
      ["reaction_added", `telegram:${adapterId}:${CHAT}`, "42"],
    ])
  })

  it("takes one update once and two updates of one second twice", async () => {
    const adapterId = await sentMessage()
    const updates = [1, 1, 2].flatMap((id) => reactions(adapterId, CHAT, 42, id))
    for (const event of updates) await getBus().dispatchInboundFull(event)
    await getBus().flushInboundTurns()
    expect(dispatchTrigger).toHaveBeenCalledTimes(4)
    expect(new Set(dispatchTrigger.mock.calls.map(([input]) => input.occurrenceKey)).size).toBe(4)
  })
})

describe("the character a workflow trigger asks for", () => {
  it.each([
    ["the bot's own", { defaultCharacterId: "alice" }, undefined, 1],
    ["the conversation's", { defaultCharacterId: "bob" }, { characterId: "alice" }, 1],
    ["another one", { defaultCharacterId: "bob" }, undefined, 0],
    ["none", { defaultCharacterId: "alice" }, { characterDisabled: true }, 0],
  ] as const)("matches %s", async (_name, adapter, override, times) => {
    const adapterId = await bot(adapter)
    workflow("alice-only", { characterId: "alice" }, "trigger.connector.inbound")
    const event = message(adapterId, 1, "hello")
    if (override)
      await upsertByConversationKey({
        conversationKey: event.conversationKey,
        sessionId: "s",
        ...override,
      })
    await getBus().dispatchInboundFull(event)
    await getBus().flushInboundTurns()
    expect(dispatchTrigger).toHaveBeenCalledTimes(times)
  })
})
