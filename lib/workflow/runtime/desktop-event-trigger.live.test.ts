/**
 * @jest-environment jsdom
 *
 * What the desktop back end listens for, against real deployments and real
 * live queries. `desktop-event-trigger.test.ts` seeds the subscription index
 * by hand, so nothing there notices a runner that follows the wrong table: this
 * one follows the drafts no more, and only a publish, a rollback, an unpublish
 * or a pause may change what it asks the back end for.
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

jest.mock("./trigger-bridge", () => ({ dispatchTrigger: jest.fn() }))
jest.mock("@/lib/automation/client", () => ({
  desktop: {
    subscribeEvents: jest.fn(async () => 1),
    unsubscribeEvents: jest.fn(async () => undefined),
  },
  listenUiaEvents: jest.fn(async () => jest.fn()),
}))

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { getDb } from "@/lib/db/schema"
import type { EventFilter } from "@/lib/automation/types"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

import { disposeDesktopEventTrigger, initDesktopEventTrigger } from "./desktop-event-trigger"
import { disposeTriggerSubscriptions, initTriggerSubscriptions } from "./trigger-subscriptions"

function wf(id: string, params: Record<string, unknown>): WorkflowRow {
  return {
    id,
    schemaVersion: 2,
    name: id,
    createdAt: 0,
    updatedAt: 0,
    nodes: [
      {
        id: `${id}_n1`,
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
  let nextId = 1
  const subscribe = jest.fn(async (_filter: EventFilter) => nextId++)
  const unsubscribe = jest.fn(async (_id: number) => undefined)
  const listen = jest.fn(async (_handler: unknown) => jest.fn())
  return { subscribe, unsubscribe, listen, now: () => 100_000 }
}

async function until(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

let versions = 0

/** Publish a definition; returns the version id a rollback can point at. */
async function publish(row: WorkflowRow): Promise<string> {
  versions += 1
  const id = `wfv_${row.id}_${versions}`
  await getDb().workflowVersions.put({
    id,
    accountId: getActiveAccountId(),
    workflowId: row.id,
    sequence: versions,
    definition: row,
    digest: id,
    name: row.name,
    createdAt: versions,
  } as never)
  await pointAt(row.id, id)
  return id
}

async function pointAt(
  workflowId: string,
  versionId: string,
  status: "active" | "disabled" = "active"
): Promise<void> {
  await getDb().workflowDeployments.put({
    id: `wfd_${workflowId}`,
    accountId: getActiveAccountId(),
    workflowId,
    environment: "production",
    versionId,
    revision: versions,
    status,
    createdAt: 0,
    updatedAt: Date.now(),
  } as never)
}

/** The kinds of every subscription that is open now. */
function openKinds(deps: ReturnType<typeof makeDeps>): string[][] {
  const closed = new Set(deps.unsubscribe.mock.calls.map(([id]) => id))
  return deps.subscribe.mock.calls
    .map(([filter], index) => ({ id: index + 1, kinds: filter.kinds as string[] }))
    .filter(({ id }) => !closed.has(id))
    .map(({ kinds }) => kinds)
}

const quiet = () => new Promise((resolve) => setTimeout(resolve, 150))

const restoreDb = setupDbTestFixture()
beforeEach(restoreDb)

afterEach(() => {
  disposeDesktopEventTrigger()
  disposeTriggerSubscriptions()
})

function start(): ReturnType<typeof makeDeps> {
  const deps = makeDeps()
  initTriggerSubscriptions()
  initDesktopEventTrigger(deps)
  return deps
}

describe("what the desktop back end listens for", () => {
  it("is nothing while the trigger exists only in a draft", async () => {
    const deps = start()
    await getDb().workflows.put(wf("wf1", { kinds: ["focus-changed"] }))
    await quiet()
    expect(deps.subscribe).not.toHaveBeenCalled()
    expect(deps.listen).not.toHaveBeenCalled()

    await publish(wf("wf1", { kinds: ["focus-changed"] }))
    await until(() => openKinds(deps).length === 1, "the publish")
    expect(openKinds(deps)).toEqual([["focus-changed"]])
    // The UIA listener is attached lazily, only once a subscription exists.
    expect(deps.listen).toHaveBeenCalledTimes(1)
  })

  it("stays the published filter while the draft is edited, disabled or deleted", async () => {
    await getDb().workflows.put(wf("wf1", { kinds: ["focus-changed"] }))
    await publish(wf("wf1", { kinds: ["focus-changed"] }))
    const deps = start()
    await until(() => openKinds(deps).length === 1, "the published filter")

    await getDb().workflows.put(wf("wf1", { kinds: ["structure-changed"] }))
    await quiet()
    const disabled = wf("wf1", { kinds: ["focus-changed"] })
    disabled.nodes[0].data.disabled = true
    await getDb().workflows.put(disabled)
    await quiet()
    await getDb().workflows.delete("wf1")
    await quiet()
    expect(deps.subscribe).toHaveBeenCalledTimes(1)
    expect(deps.unsubscribe).not.toHaveBeenCalled()
  })

  it("changes with a publish and goes back with a rollback", async () => {
    const first = await publish(wf("wf1", { kinds: ["focus-changed"] }))
    const deps = start()
    await until(() => openKinds(deps).length === 1, "version 1")

    const second = await publish(wf("wf1", { kinds: ["structure-changed"] }))
    await until(() => openKinds(deps)[0]?.[0] === "structure-changed", "version 2")

    await pointAt("wf1", first)
    await until(() => openKinds(deps)[0]?.[0] === "focus-changed", "the rollback")

    await pointAt("wf1", second, "disabled")
    await until(() => openKinds(deps).length === 0, "the unpublish")
  })

  it("leaves out a trigger that is paused, until it is resumed", async () => {
    await getDb().workflows.put(wf("wf1", { kinds: ["focus-changed"] }))
    await publish(wf("wf1", { kinds: ["focus-changed"] }))
    const deps = start()
    await until(() => openKinds(deps).length === 1, "the published filter")

    await getDb().workflows.update("wf1", { triggerPauses: { wf1_n1: 1 } })
    await until(() => openKinds(deps).length === 0, "the pause")

    await getDb().workflows.update("wf1", { triggerPauses: undefined })
    await until(() => openKinds(deps).length === 1, "the resume")
  })

  it("stops following once disposed", async () => {
    const deps = start()
    await quiet()
    disposeDesktopEventTrigger()
    await publish(wf("wf1", { kinds: ["focus-changed"] }))
    await quiet()
    expect(deps.subscribe).not.toHaveBeenCalled()
  })
})
