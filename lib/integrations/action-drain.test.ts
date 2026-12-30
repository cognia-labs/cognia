import { createActionDrain, type ActionDrainPorts } from "./action-drain"

type Job = { id: string; accountId: string }

/** A store of due jobs whose runs end only when the test says so. */
function harness(limits = { total: 4, perAccount: 2, page: 10 }) {
  const due: Job[] = []
  const running = new Map<string, { job: Job; finish: () => void; fail: () => void }>()
  const started: string[] = []
  const pages: number[] = []
  const elsewhere = new Map<string, number>()
  const onError = jest.fn()
  const ports: ActionDrainPorts = {
    dueIds: jest.fn(async () => due.map((job) => job.id)),
    accountsOf: async (ids) => {
      pages.push(ids.length)
      return due.filter((job) => ids.includes(job.id))
    },
    run: (id) => {
      const job = due.find((entry) => entry.id === id)!
      started.push(id)
      return new Promise<void>((resolve, reject) => {
        const settle = (end: () => void) => () => {
          due.splice(due.indexOf(job), 1)
          running.delete(id)
          end()
        }
        running.set(id, {
          job,
          finish: settle(resolve),
          fail: settle(() => reject(new Error(`${id} failed`))),
        })
      })
    },
    running: (accountId) => elsewhere.get(accountId) ?? 0,
    onError,
  }
  const add = (accountId: string, count: number, prefix = accountId) => {
    for (let index = 0; index < count; index++) due.push({ id: `${prefix}${index}`, accountId })
  }
  const settle = async () => {
    for (let turn = 0; turn < 30; turn++) await Promise.resolve()
  }
  const finishAll = async () => {
    while (running.size) {
      for (const run of [...running.values()]) run.finish()
      await settle()
    }
  }
  return {
    ...createActionDrain(ports, limits),
    ports,
    add,
    due,
    running,
    started,
    pages,
    elsewhere,
    onError,
    settle,
    finishAll,
  }
}

describe("createActionDrain", () => {
  it("bounds what is in flight and reads a backlog only as far as free slots need", async () => {
    const drain = harness({ total: 4, perAccount: 4, page: 10 })
    drain.add("a", 500)
    const done = drain.drain()
    await drain.settle()
    expect(drain.running.size).toBe(4)
    expect(drain.pages).toEqual([10])
    let peak = 0
    while (drain.running.size) {
      peak = Math.max(peak, drain.running.size)
      drain.running.values().next().value!.finish()
      await drain.settle()
    }
    expect(peak).toBe(4)
    expect(await done).toHaveLength(500)
    expect(new Set(drain.started).size).toBe(500)
  })

  it("starts another account's job at once, however long the first account's backlog is", async () => {
    const drain = harness()
    drain.add("a", 60)
    drain.add("b", 1)
    void drain.drain()
    await drain.settle()
    expect(drain.started).toEqual(["a0", "a1", "b0"])
    await drain.finishAll()
  })

  it("gives accounts turns when the Host has fewer slots than they need", async () => {
    const drain = harness({ total: 2, perAccount: 2, page: 10 })
    drain.add("a", 4)
    drain.add("b", 4)
    void drain.drain()
    await drain.settle()
    expect(drain.started).toEqual(["a0", "b0"])
    await drain.finishAll()
    expect(drain.started).toEqual(["a0", "b0", "a1", "b1", "a2", "b2", "a3", "b3"])
  })

  it("runs one pass at a time, which picks up what became due while it waits", async () => {
    const drain = harness({ total: 4, perAccount: 1, page: 10 })
    drain.add("a", 3)
    const first = drain.drain()
    await drain.settle()
    drain.add("c", 1)
    const second = drain.drain()
    await drain.settle()
    expect(drain.started).toEqual(["a0", "c0"])
    await drain.finishAll()
    expect(await first).toEqual(await second)
    expect(drain.started).toEqual(["a0", "c0", "a1", "a2"])
  })

  it("reconsiders a detached job before another account's backlog can advance", async () => {
    const drain = harness({ total: 2, perAccount: 1, page: 3 })
    drain.add("a", 1)
    drain.add("b", 2)
    let detached = true
    const accountsOf = drain.ports.accountsOf
    drain.ports.accountsOf = async (ids) =>
      (await accountsOf(ids)).filter((job) => !detached || job.accountId !== "a")

    const first = drain.drain()
    await drain.settle()
    expect(drain.started).toEqual(["b0"])
    expect(drain.pages).toEqual([3])

    detached = false
    const second = drain.drain()
    await drain.settle()
    expect(drain.started).toEqual(["b0", "a0"])
    expect(drain.pages).toEqual([3, 1])
    const third = drain.drain()
    await drain.settle()
    expect(drain.running.size).toBe(2)
    await drain.finishAll()
    expect(drain.started).toEqual(["b0", "a0", "b1"])
    expect(drain.pages).toEqual([3, 1])
    for (const pass of [first, second, third]) expect(await pass).toEqual(drain.started)
  })

  it("does not start a job twice while a long one is still running", async () => {
    const drain = harness()
    drain.add("a", 1)
    void drain.drain()
    await drain.settle()
    void drain.drain()
    await drain.settle()
    expect(drain.started).toEqual(["a0"])
    await drain.finishAll()
  })

  it("counts slots others hold, and goes on when one of them is freed", async () => {
    const drain = harness()
    drain.add("a", 1)
    drain.elsewhere.set("a", 2)
    void drain.drain()
    await drain.settle()
    expect(drain.started).toEqual([])
    drain.elsewhere.set("a", 1)
    drain.slotFreed()
    await drain.settle()
    expect(drain.started).toEqual(["a0"])
    await drain.finishAll()
  })

  it("reports a job that could not be run and runs the rest", async () => {
    const drain = harness({ total: 1, perAccount: 1, page: 10 })
    drain.add("a", 2)
    const done = drain.drain()
    await drain.settle()
    drain.running.get("a0")!.fail()
    await drain.settle()
    expect(drain.onError).toHaveBeenCalledWith("a0", expect.any(Error))
    await drain.finishAll()
    expect(await done).toEqual(["a0", "a1"])
  })

  it("can be asked again after a pass that could not read what is due", async () => {
    const drain = harness()
    drain.add("a", 1)
    jest.mocked(drain.ports.dueIds).mockRejectedValueOnce(new Error("closed"))
    await expect(drain.drain()).rejects.toThrow("closed")
    const done = drain.drain()
    await drain.settle()
    await drain.finishAll()
    expect(await done).toEqual(["a0"])
  })
})
