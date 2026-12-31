import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  evalExecutionLockName,
  recoverEvalQueueOnStartup,
  recoverUnownedEvalQueue,
} from "./recovery"

beforeEach(setupDbTestFixture({ seeded: false }))

describe("evaluation queue startup recovery", () => {
  it("recovers running experiments and returns the latest resumable state", async () => {
    const recover = jest.fn(async (id: string) => ({
      interruptedTaskIds: id === "new" ? ["ambiguous"] : [],
      requeuedTaskIds: id === "old" ? ["safe"] : [],
    }))
    const result = await recoverEvalQueueOnStartup({
      listCandidates: async () => [
        { id: "old", state: "running", updatedAt: 1 },
        { id: "new", state: "running", updatedAt: 2 },
        { id: "paused", state: "paused", updatedAt: 3 },
      ],
      recover,
    })

    expect(recover).toHaveBeenCalledTimes(2)
    expect(result).toEqual([
      { experimentId: "paused", state: "paused" },
      { experimentId: "new", state: "interrupted" },
      { experimentId: "old", state: "queued" },
    ])
  })
})

describe("recovery of a queue nobody owns", () => {
  const scope = () => ({ db: getDb(), assertActive: () => undefined })
  const experimentState = async () => (await getDb().evalExperiments.get("e"))?.state
  const locks = Object.getOwnPropertyDescriptor(globalThis, "navigator")

  beforeEach(async () => {
    const db = getDb()
    await db.evalExperiments.bulkPut([
      { id: "e", state: "running", reservedCost: 2, updatedAt: 1 },
      { id: "paused", state: "paused", reservedCost: 0, updatedAt: 1 },
    ] as never)
    await db.evalTasks.put({
      id: "t",
      experimentId: "e",
      state: "running",
      reservedCost: 2,
      updatedAt: 1,
    } as never)
  })
  afterEach(() => {
    if (locks) Object.defineProperty(globalThis, "navigator", locks)
    for (const name of ["window", "document"]) Reflect.deleteProperty(globalThis, name)
  })
  const withoutWebLocks = () =>
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} })

  it("recovers once under the lock the running side holds", async () => {
    await expect(recoverUnownedEvalQueue(scope())).resolves.toBe(true)
    expect(await experimentState()).toBe("interrupted")
    expect((await getDb().evalExperiments.get("paused"))?.state).toBe("paused")
    const after = await getDb().evalTasks.toArray()
    await expect(recoverUnownedEvalQueue(scope())).resolves.toBe(true)
    expect(await getDb().evalTasks.toArray()).toEqual(after)
  })

  it("does nothing while the lock is held", async () => {
    let release!: () => void
    await new Promise<void>((granted) => {
      void navigator.locks.request(evalExecutionLockName(getDb().name), () => {
        granted()
        return new Promise<void>((resolve) => {
          release = resolve
        })
      })
    })
    try {
      await expect(recoverUnownedEvalQueue(scope())).resolves.toBe(false)
      expect(await experimentState()).toBe("running")
    } finally {
      release()
    }
  })

  it("does nothing in a browser window that cannot see other windows", async () => {
    withoutWebLocks()
    Object.assign(globalThis, { window: { addEventListener: () => undefined }, document: {} })
    await expect(recoverUnownedEvalQueue(scope())).resolves.toBe(false)
    expect(await experimentState()).toBe("running")
  })

  it("recovers on a headless Host without a lock manager, which owns its database", async () => {
    withoutWebLocks()
    await expect(recoverUnownedEvalQueue(scope())).resolves.toBe(true)
    expect(await experimentState()).toBe("interrupted")
  })

  it("writes nothing once another account is open", async () => {
    const inactive = {
      db: getDb(),
      assertActive: () => {
        throw new Error("switched")
      },
    }
    await expect(recoverUnownedEvalQueue(inactive)).rejects.toThrow("switched")
    expect(await experimentState()).toBe("running")
    const { held } = await navigator.locks.query()
    expect(held).toEqual([])
  })
})
