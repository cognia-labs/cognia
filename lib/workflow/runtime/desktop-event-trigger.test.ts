/**
 * @jest-environment jsdom
 *
 * Coverage for the trigger.desktop.event fan-out: backend subscription
 * lifecycle, kind matching, the PII gate on element names, the loop guard and
 * the cooldown, and the Bots' own subscription through `bot-dispatch`.
 */

// A Dexie live query stays silent where there is no IndexedDB.
import "fake-indexeddb/auto"

let workflowRows: { id: string }[] = []
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    workflows: {
      bulkGet: async (ids: string[]) => ids.map((id) => workflowRows.find((row) => row.id === id)),
    },
  }),
}))

const ADMITTED = { kind: "admitted", receipt: { kind: "run", runId: "r1" } }
const dispatchTriggerMock = jest.fn()
jest.mock("./trigger-bridge", () => ({
  dispatchTrigger: (event: unknown) => dispatchTriggerMock(event),
}))

const hasNoLeakingPiiMock = jest.fn<boolean, [string]>(() => true)
jest.mock("@cognia/redact", () => ({
  hasNoLeakingPii: (text: string) => hasNoLeakingPiiMock(text),
}))

const automationSubscribeMock = jest.fn(async (_filter: unknown) => 41)
const automationUnsubscribeMock = jest.fn(async (_id: number) => undefined)
const automationListenMock = jest.fn(async (_handler: unknown) => jest.fn())
jest.mock("@/lib/automation/client", () => ({
  desktop: {
    subscribeEvents: (filter: unknown) => automationSubscribeMock(filter),
    unsubscribeEvents: (id: number) => automationUnsubscribeMock(id),
  },
  listenUiaEvents: (handler: unknown) => automationListenMock(handler),
}))

import {
  initDesktopEventTrigger,
  disposeDesktopEventTrigger,
  _injectUiaEventForTest,
  botEventKinds,
  SUBSCRIBE_RETRY_DELAYS_MS,
} from "./desktop-event-trigger"
import { triggerRegistrationOf } from "./trigger-registration-health"
import { __resetPortsForTesting, __setPortForTesting } from "@/lib/modules/ports"
import type { BotDispatchPort } from "@/types/modules/ports/bot-dispatch"
import { _resetEventCausesForTest, DESKTOP_SUBJECT, whileActingOn } from "./event-cause"
import {
  _seedTriggerSubscriptionsForTest,
  disposeTriggerSubscriptions,
} from "./trigger-subscriptions"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

function wf(id: string, params: Record<string, unknown>): WorkflowRow {
  return {
    id,
    schemaVersion: 2,
    name: id,
    createdAt: 0,
    updatedAt: 0,
    nodes: [
      {
        id: `${id}-n1`,
        type: "trigger.desktop.event",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { params },
      },
    ] as WorkflowRow["nodes"],
    edges: [],
    settings: {} as WorkflowRow["settings"],
  }
}

function makeDeps() {
  const subscribe = jest.fn(async () => 7)
  const unsubscribe = jest.fn(async () => undefined)
  const listen = jest.fn(async (_handler: (p: never) => void) => jest.fn())
  let nowValue = 100_000
  return {
    subscribe,
    unsubscribe,
    listen,
    now: () => nowValue,
    advance: (ms: number) => {
      nowValue += ms
    },
  }
}

/**
 * Lets Dexie's live query answer. Counted in turns of the event loop: a fixed
 * time is over before the query's own timers ran when the machine is busy.
 */
const flush = async () => {
  for (let turn = 0; turn < 10; turn++) await new Promise((r) => setTimeout(r, 0))
}

function publish(...rows: WorkflowRow[]): void {
  workflowRows = rows
  _seedTriggerSubscriptionsForTest(rows)
}

// No Bots unless a test installs them: the runner then subscribes for the
// workflows alone, as on a deployment without the bot module.
beforeEach(() => {
  __setPortForTesting("bot-dispatch", null)
})

afterEach(() => {
  __resetPortsForTesting()
  disposeDesktopEventTrigger()
  disposeTriggerSubscriptions()
  _resetEventCausesForTest()
  workflowRows = []
  dispatchTriggerMock.mockReset().mockResolvedValue(ADMITTED)
  hasNoLeakingPiiMock.mockReset().mockReturnValue(true)
  automationSubscribeMock.mockClear()
  automationUnsubscribeMock.mockClear()
  automationListenMock.mockClear()
})

describe("initDesktopEventTrigger", () => {
  it("subscribes the backend once while a node exists and releases on dispose", async () => {
    publish(wf("wf1", {}))
    const deps = makeDeps()
    initDesktopEventTrigger(deps)
    await flush()
    expect(deps.subscribe).toHaveBeenCalledTimes(1)
    expect(deps.subscribe).toHaveBeenCalledWith({
      kinds: ["focus-changed", "property-changed", "structure-changed"],
    })
    expect(deps.listen).toHaveBeenCalledTimes(1)

    disposeDesktopEventTrigger()
    await flush()
    expect(deps.unsubscribe).toHaveBeenCalledWith(7)
  })

  it("does not subscribe when no workflow carries the node", async () => {
    workflowRows = []
    const deps = makeDeps()
    initDesktopEventTrigger(deps)
    await flush()
    expect(deps.subscribe).not.toHaveBeenCalled()
  })

  it("uses the automation client defaults when no dependencies are injected", async () => {
    publish(wf("wf1", { kinds: ["property-changed"] }))
    initDesktopEventTrigger()
    await flush()
    await flush()

    expect(automationSubscribeMock).toHaveBeenCalledWith({ kinds: ["property-changed"] })
    expect(automationListenMock).toHaveBeenCalledTimes(1)

    disposeDesktopEventTrigger()
    await flush()
    expect(automationUnsubscribeMock).toHaveBeenCalledWith(41)
  })
})

describe("a filter the backend refuses", () => {
  const refusal = (code: string) => JSON.stringify({ code, message: "busy" })
  const health = () => triggerRegistrationOf("wf1", "wf1-n1")

  /** The retries waiting for their delay. Every other timer runs as usual. */
  let waiting: { ms: number; run: () => void }[] = []
  beforeEach(() => {
    waiting = []
    const realSetTimeout = globalThis.setTimeout
    jest.spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms: number,
      ...args: never[]
    ) => {
      if (!(SUBSCRIBE_RETRY_DELAYS_MS as readonly number[]).includes(ms))
        return realSetTimeout(run, ms, ...args)
      waiting.push({ ms, run })
      return undefined
    }) as unknown as typeof setTimeout)
  })
  afterEach(() => jest.restoreAllMocks())
  const retry = async () => {
    waiting.pop()!.run()
    await flush()
  }

  it("is tried again after growing waits, and shown until it works", async () => {
    publish(wf("wf1", { kinds: ["focus-changed"] }))
    const deps = makeDeps()
    deps.subscribe.mockRejectedValueOnce(refusal("BACKEND_ERROR"))
    deps.subscribe.mockRejectedValueOnce(new Error("gone"))
    initDesktopEventTrigger(deps)
    await flush()
    expect(health()).toMatchObject({ status: "failed", error: "Backend error: busy" })
    expect(waiting.map(({ ms }) => ms)).toEqual([SUBSCRIBE_RETRY_DELAYS_MS[0]])

    await retry()
    expect(health()).toMatchObject({ status: "failed", error: "gone" })
    expect(waiting.map(({ ms }) => ms)).toEqual([SUBSCRIBE_RETRY_DELAYS_MS[1]])

    await retry()
    expect(deps.subscribe).toHaveBeenCalledTimes(3)
    expect(health()).toMatchObject({ status: "registered" })
    expect(waiting).toEqual([])
  })

  it("is left alone where this computer has no such events", async () => {
    publish(wf("wf1", {}))
    const deps = makeDeps()
    deps.subscribe.mockRejectedValue(refusal("UNSUPPORTED_PLATFORM") as never)
    initDesktopEventTrigger(deps)
    await flush()
    expect(deps.subscribe).toHaveBeenCalledTimes(1)
    expect(health()).toMatchObject({ status: "failed" })
    expect(waiting).toEqual([])
  })

  it("waits for the picked control whose application is not open yet", async () => {
    publish(wf("wf1", { scope: "ael1:save" }))
    const deps = makeDeps()
    deps.subscribe.mockRejectedValueOnce(refusal("STALE_ELEMENT") as never)
    initDesktopEventTrigger(deps)
    await flush()
    expect(health()).toMatchObject({ status: "failed" })
    await retry()
    expect(deps.subscribe).toHaveBeenLastCalledWith(expect.objectContaining({ scope: "ael1:save" }))
    expect(health()).toMatchObject({ status: "registered" })
  })

  it("never watches a control saved by its number in a host that has ended", async () => {
    publish(wf("wf1", { scope: "42" }))
    const deps = makeDeps()
    initDesktopEventTrigger(deps)
    await flush()
    expect(deps.subscribe).not.toHaveBeenCalled()
    expect(health()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("choose it once more"),
    })
    expect(waiting).toEqual([])

    publish(wf("wf1", { scope: "ael1:save" }))
    await flush()
    expect(health()).toMatchObject({ status: "registered" })
  })

  it("does not keep the scope it replaced", async () => {
    publish(wf("wf1", { kinds: ["focus-changed"], scope: "ael1:a" }))
    const deps = makeDeps()
    initDesktopEventTrigger(deps)
    await flush()
    deps.subscribe.mockRejectedValueOnce(refusal("BACKEND_ERROR"))
    publish(wf("wf1", { kinds: ["focus-changed"], scope: "ael1:b" }))
    await flush()
    expect(deps.unsubscribe).toHaveBeenCalledWith(7)
    await _injectUiaEventForTest({ subscriptionId: 7, kind: "focus-changed", at: 5 })
    expect(dispatchTriggerMock).not.toHaveBeenCalled()
  })

  it("attaches the event listener again when that failed", async () => {
    publish(wf("wf1", {}))
    const deps = makeDeps()
    deps.listen.mockRejectedValueOnce(new Error("no channel"))
    initDesktopEventTrigger(deps)
    await flush()
    expect(deps.subscribe).not.toHaveBeenCalled()
    expect(health()).toMatchObject({ status: "failed", error: "no channel" })
    await retry()
    expect(deps.listen).toHaveBeenCalledTimes(2)
    expect(health()).toMatchObject({ status: "registered" })
  })

  it("stops trying once disposed, and says nothing listens", async () => {
    publish(wf("wf1", {}))
    const deps = makeDeps()
    deps.subscribe.mockRejectedValue(new Error("gone") as never)
    initDesktopEventTrigger(deps)
    await flush()
    disposeDesktopEventTrigger()
    await retry()
    expect(deps.subscribe).toHaveBeenCalledTimes(1)
    expect(health()).toMatchObject({ status: "unregistered" })
  })
})

it("goes straight to the newest filter when many arrive while one is being installed", async () => {
  publish(wf("wf1", { kinds: ["focus-changed"], scope: "ael1:s0" }))
  const deps = makeDeps()
  let install: (id: number) => void = () => {}
  deps.subscribe.mockReturnValueOnce(new Promise<number>((resolve) => (install = resolve)))
  initDesktopEventTrigger(deps)
  await flush()
  for (let edit = 1; edit <= 30; edit++) {
    publish(wf("wf1", { kinds: ["focus-changed"], scope: `ael1:s${edit}` }))
    await flush()
  }
  install(6)
  await flush()
  expect(deps.subscribe).toHaveBeenCalledTimes(2)
  expect(deps.subscribe).toHaveBeenLastCalledWith({ kinds: ["focus-changed"], scope: "ael1:s30" })
  expect(deps.unsubscribe).toHaveBeenCalledTimes(1)
})

describe("desktop-event fan-out", () => {
  function seedAndInit(params: Record<string, unknown>, deps = makeDeps()) {
    const row = wf("wf1", params)
    publish(row)
    initDesktopEventTrigger(deps)
    return deps
  }

  it("dispatches matching workflows with the PII-gated payload", async () => {
    seedAndInit({})
    await _injectUiaEventForTest({ kind: "focus-changed", name: "Untitled - Notepad", at: 5 })
    expect(dispatchTriggerMock).toHaveBeenCalledTimes(1)
    expect(dispatchTriggerMock.mock.calls[0][0]).toMatchObject({
      workflowId: "wf1",
      kind: "trigger.desktop.event",
      payload: { kind: "focus-changed", name: "Untitled - Notepad", at: 5 },
    })
  })

  it("omits the element name when it fails the PII gate", async () => {
    seedAndInit({})
    hasNoLeakingPiiMock.mockReturnValue(false)
    await _injectUiaEventForTest({ kind: "focus-changed", name: "alice@example.com", at: 5 })
    const payload = (dispatchTriggerMock.mock.calls[0][0] as { payload: Record<string, unknown> })
      .payload
    expect(payload.name).toBeUndefined()
    expect(payload.kind).toBe("focus-changed")
  })

  it.each([
    { kinds: ["text-selection-changed"] },
    { kinds: ["focus-changed", "text-selection-changed"] },
  ])("subscribes to explicit text selection events for $kinds", async ({ kinds }) => {
    const deps = seedAndInit({ kinds })
    await flush()
    expect(deps.subscribe).toHaveBeenCalledWith({ kinds })
    await _injectUiaEventForTest({ subscriptionId: 7, kind: "text-selection-changed", at: 5 })
    expect(dispatchTriggerMock).toHaveBeenCalledTimes(1)
  })

  it("does not send untagged selection events to default subscriptions", async () => {
    seedAndInit({})
    await _injectUiaEventForTest({ kind: "text-selection-changed", at: 5 })
    expect(dispatchTriggerMock).not.toHaveBeenCalled()
  })

  it("respects the node's kinds filter", async () => {
    seedAndInit({ kinds: ["structure-changed"] })
    await _injectUiaEventForTest({ kind: "focus-changed", at: 5 })
    expect(dispatchTriggerMock).not.toHaveBeenCalled()
  })

  it("routes a duplicated node id to its own workflow scope", async () => {
    const original = wf("original", { kinds: ["focus-changed"], scope: "ael1:a" })
    const copy = wf("copy", { kinds: ["focus-changed"], scope: "ael1:b" })
    copy.nodes[0].id = original.nodes[0].id
    publish(original, copy)
    const deps = makeDeps()
    deps.subscribe.mockResolvedValueOnce(20).mockResolvedValueOnce(21)
    initDesktopEventTrigger(deps)
    await flush()
    await flush()
    await _injectUiaEventForTest({ subscriptionId: 21, kind: "focus-changed", at: 5 })
    expect(dispatchTriggerMock).toHaveBeenCalledTimes(1)
    expect(dispatchTriggerMock).toHaveBeenCalledWith(
      expect.objectContaining({ workflowId: "copy", triggerId: "original-n1" })
    )
  })

  it("routes distinct kind/scope subscriptions back to only their owning trigger nodes", async () => {
    // `["ael1:…"]` is how a scope was persisted while `elementRef()` wrapped
    // it in a tuple. Such a node still resolves, and the backend is sent the
    // bare string the Rust `ElementRef(String)` newtype actually deserializes.
    const focus = wf("wf_focus", { kinds: ["focus-changed"], scope: ["ael1:scope-a"] })
    const structure = wf("wf_structure", {
      kinds: ["structure-changed"],
      scope: "ael1:scope-b",
      cooldownMs: 0,
    })
    publish(focus, structure)
    const deps = makeDeps()
    let nextSubscriptionId = 10
    deps.subscribe.mockImplementation(async () => nextSubscriptionId++)
    initDesktopEventTrigger(deps)
    await flush()
    await flush()

    expect(deps.subscribe).toHaveBeenCalledTimes(2)
    expect(deps.subscribe).toHaveBeenNthCalledWith(1, {
      kinds: ["focus-changed"],
      scope: "ael1:scope-a",
    })
    expect(deps.subscribe).toHaveBeenNthCalledWith(2, {
      kinds: ["structure-changed"],
      scope: "ael1:scope-b",
    })

    await _injectUiaEventForTest({
      subscriptionId: 11,
      kind: "structure-changed",
      name: "Dialog",
      controlType: "Window",
      processId: 42,
      structureChangeType: "ChildAdded",
      runtimeId: [1, 2, 3],
      at: 5,
    })

    expect(dispatchTriggerMock).toHaveBeenCalledTimes(1)
    expect(dispatchTriggerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowId: "wf_structure",
        triggerId: "wf_structure-n1",
        payload: expect.objectContaining({
          kind: "structure-changed",
          controlType: "Window",
          processId: 42,
          structureChangeType: "ChildAdded",
          runtimeId: [1, 2, 3],
        }),
      })
    )
  })

  it("holds a node back for its cooldown", async () => {
    const deps = seedAndInit({ cooldownMs: 2000 })
    await _injectUiaEventForTest({ kind: "focus-changed", at: 1 })
    await _injectUiaEventForTest({ kind: "focus-changed", at: 2 })
    expect(dispatchTriggerMock).toHaveBeenCalledTimes(1)

    deps.advance(2001)
    await _injectUiaEventForTest({ kind: "focus-changed", at: 3 })
    expect(dispatchTriggerMock).toHaveBeenCalledTimes(2)
  })

  it("hands on what a person does while the workflow runs", async () => {
    seedAndInit({ cooldownMs: 0 })
    let finish: (value: unknown) => void = () => {}
    dispatchTriggerMock.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
    const first = _injectUiaEventForTest({ kind: "focus-changed", at: 1 })
    await _injectUiaEventForTest({ kind: "focus-changed", at: 2 })
    expect(dispatchTriggerMock).toHaveBeenCalledTimes(2)
    finish(ADMITTED)
    await first
  })

  it("does not start the workflow whose own desktop step moved the focus", async () => {
    publish(wf("wf1", { cooldownMs: 0 }), wf("wf2", { cooldownMs: 0 }))
    initDesktopEventTrigger(makeDeps())
    await whileActingOn(DESKTOP_SUBJECT, "wf1", () =>
      _injectUiaEventForTest({ kind: "focus-changed", at: 1 })
    )
    expect(dispatchTriggerMock).toHaveBeenCalledTimes(1)
    expect(dispatchTriggerMock.mock.calls[0][0]).toMatchObject({ workflowId: "wf2" })
  })
})

describe("Bot desktop events", () => {
  let botListener: ((types: ReadonlySet<string>) => void) | undefined
  const stopBotWatch = jest.fn()
  const desktopEvent = jest.fn<Promise<void>, Parameters<BotDispatchPort["desktopEvent"]>>(
    async () => undefined
  )

  beforeEach(() => {
    botListener = undefined
    stopBotWatch.mockClear()
    desktopEvent.mockClear()
    __setPortForTesting("bot-dispatch", {
      connectorInbound: async () => ({}),
      desktopEvent,
      workflowCompleted: async () => undefined,
      hostEvent: async () => ({ delivered: false }),
      cancelConversationDeliveries: async () => 0,
      runExchanges: async () => [],
      runSpend: async () => ({ tokens: 0, costUsd: 0, partial: false }),
      watchDesktopEventTypes: (listener) => {
        botListener = listener
        return stopBotWatch
      },
    })
  })

  async function botsWant(types: string[]) {
    botListener?.(new Set(types))
    await flush()
    await flush()
  }

  it("maps Bot types onto UI automation kinds and ignores the pet's", () => {
    expect(
      botEventKinds(new Set(["desktop.focus-changed", "desktop.pet.levelUp", "desktop.bogus"]))
    ).toEqual(["focus-changed"])
  })

  it("subscribes for the Bots with no workflow and hands them its events", async () => {
    const deps = makeDeps()
    initDesktopEventTrigger(deps)
    await flush()
    expect(deps.subscribe).not.toHaveBeenCalled()

    await botsWant(["desktop.focus-changed", "desktop.pet.levelUp"])
    expect(deps.subscribe).toHaveBeenCalledTimes(1)
    expect(deps.subscribe).toHaveBeenCalledWith({ kinds: ["focus-changed"] })
    expect(deps.listen).toHaveBeenCalledTimes(1)

    await _injectUiaEventForTest({ subscriptionId: 7, kind: "focus-changed", name: "Inbox", at: 1 })
    await flush()
    expect(desktopEvent).toHaveBeenCalledTimes(1)
    expect(desktopEvent).toHaveBeenCalledWith({
      type: "desktop.focus-changed",
      sourceRecordId: expect.stringMatching(/^uia:focus-changed:1:\d+$/),
      payload: { kind: "focus-changed", name: "Inbox" },
      occurredAt: 100_000,
    })
    expect(dispatchTriggerMock).not.toHaveBeenCalled()
  })

  it("gives two events stamped with the same millisecond their own Bot events", async () => {
    initDesktopEventTrigger(makeDeps())
    await flush()
    await botsWant(["desktop.focus-changed"])

    await _injectUiaEventForTest({ subscriptionId: 7, kind: "focus-changed", at: 5 })
    await _injectUiaEventForTest({ subscriptionId: 7, kind: "focus-changed", at: 5 })
    await flush()
    const ids = desktopEvent.mock.calls.map(([input]) => input.sourceRecordId)
    expect(new Set(ids).size).toBe(2)
  })

  it("drops a listener attached after the runner was disposed", async () => {
    const deps = makeDeps()
    const unlisten = jest.fn()
    let attach: ((fn: () => void) => void) | undefined
    deps.listen.mockImplementation(
      () => new Promise<() => void>((resolve) => (attach = resolve)) as never
    )
    initDesktopEventTrigger(deps)
    await flush()
    await botsWant(["desktop.focus-changed"])
    expect(attach).toBeDefined()

    disposeDesktopEventTrigger()
    attach!(unlisten)
    await flush()
    expect(unlisten).toHaveBeenCalledTimes(1)
  })

  it("hands the Bots the redacted name only", async () => {
    initDesktopEventTrigger(makeDeps())
    await flush()
    await botsWant(["desktop.focus-changed"])
    hasNoLeakingPiiMock.mockReturnValue(false)

    await _injectUiaEventForTest({
      subscriptionId: 7,
      kind: "focus-changed",
      name: "alice@example.com",
      at: 1,
    })
    await flush()
    expect(desktopEvent.mock.calls[0][0].payload).toEqual({ kind: "focus-changed" })
  })

  it("shares a workflow group with the same filter and hands each event to both once", async () => {
    const row = wf("wf1", {})
    publish(row)
    const deps = makeDeps()
    initDesktopEventTrigger(deps)
    await flush()
    await botsWant([
      "desktop.focus-changed",
      "desktop.property-changed",
      "desktop.structure-changed",
    ])

    expect(deps.subscribe).toHaveBeenCalledTimes(1)
    await _injectUiaEventForTest({ subscriptionId: 7, kind: "focus-changed", at: 1 })
    await flush()
    expect(dispatchTriggerMock).toHaveBeenCalledTimes(1)
    expect(desktopEvent).toHaveBeenCalledTimes(1)
  })

  it("keeps a workflow's scoped events from the Bots", async () => {
    const row = wf("wf1", { kinds: ["focus-changed"], scope: "ael1:scope-a" })
    publish(row)
    const deps = makeDeps()
    let nextSubscriptionId = 10
    deps.subscribe.mockImplementation(async () => nextSubscriptionId++)
    initDesktopEventTrigger(deps)
    await flush()
    await botsWant(["desktop.focus-changed"])

    expect(deps.subscribe).toHaveBeenCalledTimes(2)
    expect(deps.subscribe).toHaveBeenNthCalledWith(2, { kinds: ["focus-changed"] })
    await _injectUiaEventForTest({ subscriptionId: 10, kind: "focus-changed", at: 1 })
    await flush()
    expect(dispatchTriggerMock).toHaveBeenCalledTimes(1)
    expect(desktopEvent).not.toHaveBeenCalled()

    await _injectUiaEventForTest({ subscriptionId: 11, kind: "focus-changed", at: 2 })
    await flush()
    expect(dispatchTriggerMock).toHaveBeenCalledTimes(1)
    expect(desktopEvent).toHaveBeenCalledTimes(1)
  })

  it("releases the Bots' subscription when they stop listening and stops watching on dispose", async () => {
    const deps = makeDeps()
    initDesktopEventTrigger(deps)
    await flush()
    await botsWant(["desktop.focus-changed"])
    expect(deps.subscribe).toHaveBeenCalledTimes(1)

    await botsWant([])
    expect(deps.unsubscribe).toHaveBeenCalledWith(7)

    disposeDesktopEventTrigger()
    expect(stopBotWatch).toHaveBeenCalledTimes(1)
  })
})
