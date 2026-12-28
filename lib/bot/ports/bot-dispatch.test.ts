/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { __resetDbForTesting, getDb } from "@/lib/db/schema"
import { countRowsRead } from "@/lib/db/test-fixture"

const dispatchConnectorInboundToBots = jest.fn()
const dispatchDesktopEventToBots = jest.fn(async (_input: unknown) => ({
  enqueued: [],
  rejected: [],
  unresolved: [],
}))
const dispatchWorkflowCompletedToBots = jest.fn(async (_input: unknown) => ({
  enqueued: [],
  rejected: [],
  unresolved: [],
}))
const cancelAcceptedBotDeliveries = jest.fn(async () => 1)

jest.mock("../sources/connector-inbound", () => ({
  dispatchConnectorInboundToBots: (input: unknown) => dispatchConnectorInboundToBots(input),
}))
jest.mock("../sources/desktop-event", () => ({
  dispatchDesktopEventToBots: (input: unknown) => dispatchDesktopEventToBots(input),
}))
jest.mock("../sources/workflow-completed", () => ({
  dispatchWorkflowCompletedToBots: (input: unknown) => dispatchWorkflowCompletedToBots(input),
}))
const stopWatching = jest.fn()
const watchDesktopEventTypes = jest.fn(
  (_listener: (types: ReadonlySet<string>) => void) => stopWatching
)
jest.mock("../sources/desktop-event-types", () => ({
  watchDesktopEventTypes: (listener: (types: ReadonlySet<string>) => void) =>
    watchDesktopEventTypes(listener),
}))
jest.mock("../runtime/run", () => ({
  cancelAcceptedBotDeliveries: (...args: unknown[]) => cancelAcceptedBotDeliveries(...(args as [])),
}))

import { port } from "./bot-dispatch"

beforeEach(() => {
  __resetDbForTesting()
  jest.clearAllMocks()
})

describe("bot-dispatch", () => {
  it("routes an inbound message and reports only what is still owed", async () => {
    const event = { adapterId: "a", messageId: "m" } as never
    dispatchConnectorInboundToBots.mockResolvedValueOnce({
      enqueued: [],
      rejected: [],
      unresolved: [],
    })
    await expect(port.connectorInbound({ event, acceptedAt: 5 })).resolves.toEqual({})
    expect(dispatchConnectorInboundToBots).toHaveBeenCalledWith({ event, acceptedAt: 5 })
    dispatchConnectorInboundToBots.mockResolvedValueOnce({
      deferred: true,
      enqueued: [],
      rejected: [],
      unresolved: [],
    })
    await expect(port.connectorInbound({ event })).resolves.toEqual({ deferred: true })
    // A Bot whose plugin has not registered is owed the message; one that is
    // disabled or lives on another Host is not.
    dispatchConnectorInboundToBots.mockResolvedValueOnce({
      enqueued: [],
      rejected: [],
      unresolved: ["late", "elsewhere"],
      retryable: ["late"],
    })
    await expect(port.connectorInbound({ event, installationIds: ["late"] })).resolves.toEqual({
      retryInstallationIds: ["late"],
    })
    expect(dispatchConnectorInboundToBots).toHaveBeenLastCalledWith({
      event,
      installationIds: ["late"],
    })
  })

  it("routes desktop events and finished runs to their sources", async () => {
    const desktop = { type: "desktop.uia", sourceRecordId: "uia:1", payload: { kind: "focus" } }
    await port.desktopEvent(desktop)
    expect(dispatchDesktopEventToBots).toHaveBeenCalledWith(desktop)
    const run = { workflowId: "w", workflowName: "W", runId: "r", status: "succeeded" as const }
    await port.workflowCompleted(run)
    expect(dispatchWorkflowCompletedToBots).toHaveBeenCalledWith(run)
  })

  it("watches the desktop event types through the source and stops it", async () => {
    const listener = jest.fn()
    const stop = port.watchDesktopEventTypes(listener)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(watchDesktopEventTypes).toHaveBeenCalledWith(listener)
    stop()
    expect(stopWatching).toHaveBeenCalledTimes(1)
  })

  it("never starts the watch when stopped before the source loads", async () => {
    const stop = port.watchDesktopEventTypes(jest.fn())
    stop()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(watchDesktopEventTypes).not.toHaveBeenCalled()
  })

  it("cancels a conversation's own accepted deliveries up to the cutoff", async () => {
    const db = getDb()
    const delivery = (id: string, extra: Record<string, unknown>) =>
      ({
        id,
        installationId: "inst",
        status: "pending",
        receivedAt: 10,
        envelope: { binding: { adapterId: "a", conversationKey: "one" } },
        ...extra,
      }) as never
    await db.botEventDeliveries.bulkPut([
      delivery("match", {}),
      delivery("late", { receivedAt: 30 }),
      delivery("mirror", { syncedFromHost: true }),
      delivery("other", { envelope: { binding: { adapterId: "a", conversationKey: "two" } } }),
      delivery("elsewhere", { installationId: "inst-2", status: "deadletter" }),
      ...Array.from({ length: 30 }, (_, i) => delivery(`done-${i}`, { status: "succeeded" })),
      delivery("envelope-time", {
        receivedAt: 50,
        envelope: { receivedAt: 15, binding: { adapterId: "a", conversationKey: "one" } },
      }),
    ])
    const read = await countRowsRead(db.botEventDeliveries, async () => {
      await port.cancelConversationDeliveries({
        adapterId: "a",
        conversationKey: "one",
        cutoff: 20,
      })
    })
    // Finished deliveries are not read, and each installation is cancelled once.
    expect(read).toBe(6)
    expect(cancelAcceptedBotDeliveries.mock.calls).toEqual([
      ["inst-2", ["elsewhere"]],
      ["inst", ["envelope-time", "match"]],
    ])
  })

  it("cancels nothing, without loading the runtime, when no delivery matches", async () => {
    await expect(
      port.cancelConversationDeliveries({ adapterId: "a", conversationKey: "none", cutoff: 20 })
    ).resolves.toBe(0)
    expect(cancelAcceptedBotDeliveries).not.toHaveBeenCalled()
  })
})
