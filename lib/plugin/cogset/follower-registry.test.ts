import { recreateActiveDatabaseForSchemaUpgrade } from "@/lib/db/schema"
import { createCogset, updateCogsetState, getCogset, getCogsetState } from "@/lib/db/plugin-cogsets"
import { emitPluginIntentChange } from "@/lib/plugin/core/plugin-intent-events"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { startDefaultCogsetFollower } from "./follower"
import { startDefaultCogsetWriteThrough } from "./write-through"
import {
  getActiveCogsetFollower,
  getActiveCogsetWriteThrough,
  setActiveCogsetFollower,
  setActiveCogsetWriteThrough,
} from "./follower-registry"

jest.mock("@/lib/plugin/api/config-api", () => ({ subscribeAnyPluginConfigChange: () => () => {} }))
jest.mock("@/lib/execution/broker", () => ({
  getExecutionBroker: () => ({ subscribe: () => () => {}, list: () => [] }),
}))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: {
    getState: () => ({ projects: [], activeProjectId: null }),
    subscribe: () => () => {},
  },
}))

describe("follower registry", () => {
  const fixture = createDbTestFixture({ seeded: false })
  beforeAll(fixture.initialize)
  afterAll(fixture.dispose)
  it("a late disposer cannot unregister either replacement", async () => {
    const oldFollower = await startDefaultCogsetFollower()
    const oldWrite = await startDefaultCogsetWriteThrough()
    const newFollower = await startDefaultCogsetFollower()
    const newWrite = await startDefaultCogsetWriteThrough()
    const activeFollower = getActiveCogsetFollower()
    const activeWrite = getActiveCogsetWriteThrough()
    try {
      await oldFollower.stop()
      await oldWrite.stop()
      expect(activeFollower).not.toBeNull()
      expect(activeWrite).not.toBeNull()
      expect(getActiveCogsetFollower()).toBe(activeFollower)
      expect(getActiveCogsetWriteThrough()).toBe(activeWrite)
    } finally {
      await newFollower.stop()
      await newWrite.stop()
    }
    expect(getActiveCogsetFollower()).toBeNull()
    expect(getActiveCogsetWriteThrough()).toBeNull()
  })

  it("does not publish either listener if the target changes during module loading", async () => {
    const owner = new AbortController()
    const assertCurrent = () => owner.signal.throwIfAborted()
    const waiting = Promise.allSettled([
      startDefaultCogsetFollower(assertCurrent),
      startDefaultCogsetWriteThrough(assertCurrent),
    ])
    owner.abort()
    expect(await waiting).toMatchObject([
      { status: "rejected", reason: { name: "AbortError" } },
      { status: "rejected", reason: { name: "AbortError" } },
    ])
    expect(getActiveCogsetFollower()).toBeNull()
    expect(getActiveCogsetWriteThrough()).toBeNull()
  })

  it("keeps watching this account when a schema upgrade reopens its database", async () => {
    const follower = await startDefaultCogsetFollower()
    try {
      await follower.evaluate()
      await recreateActiveDatabaseForSchemaUpgrade().open()
      await updateCogsetState({
        pending: { cogsetId: "missing", reason: "runs-in-flight", since: 1 },
      })
      const deadline = Date.now() + 1500
      while ((await getCogsetState()).pending && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect((await getCogsetState()).pending).toBeUndefined()
    } finally {
      await follower.stop()
    }
  })

  it("keeps a queued manual change visible to a concurrent reconciliation until committed", async () => {
    const active = await createCogset({ name: "Active", members: [], source: { kind: "manual" } })
    await updateCogsetState({ appliedCogsetId: active.id })
    const writer = await startDefaultCogsetWriteThrough()
    emitPluginIntentChange({ pluginId: "manual", intent: "enabled", reason: "manual" })
    const stopped = writer.stop()
    try {
      await getActiveCogsetWriteThrough()?.settled()
      expect((await getCogset(active.id))?.members).toEqual([{ pluginId: "manual" }])
    } finally {
      await stopped
    }
    expect(getActiveCogsetWriteThrough()).toBeNull()
  })

  it("holds the running follower until it is cleared", () => {
    expect(getActiveCogsetFollower()).toBeNull()
    const follower = { evaluate: jest.fn(async () => undefined) }
    setActiveCogsetFollower(follower)
    expect(getActiveCogsetFollower()).toBe(follower)
    setActiveCogsetFollower(null)
    expect(getActiveCogsetFollower()).toBeNull()
  })

  it("holds the running write-through until it is cleared", () => {
    expect(getActiveCogsetWriteThrough()).toBeNull()
    const writeThrough = { settled: jest.fn(async () => undefined) }
    setActiveCogsetWriteThrough(writeThrough)
    expect(getActiveCogsetWriteThrough()).toBe(writeThrough)
    setActiveCogsetWriteThrough(null)
    expect(getActiveCogsetWriteThrough()).toBeNull()
  })
})
