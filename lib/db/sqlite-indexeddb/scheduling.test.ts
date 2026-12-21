import { queueTask } from "./scheduling"

describe("sqlite-indexeddb scheduling", () => {
  it("runs queued tasks after microtasks in FIFO macrotask order", async () => {
    const order: string[] = []
    await new Promise<void>((resolve) => {
      queueTask(() => {
        order.push("task-1")
      })
      queueTask(() => {
        order.push("task-2")
        resolve()
      })
      Promise.resolve().then(() => order.push("microtask"))
      order.push("sync")
    })
    expect(order).toEqual(["sync", "microtask", "task-1", "task-2"])
  })
})
