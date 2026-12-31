/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { acquireSessionTurnLease } from "@/lib/execution/session-turn-lock"
import type { ScheduledTask } from "@/types/scheduler"
import { conversationWaitMs, inConversation, takeConversation } from "./conversation-turn"

const pause = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))
const task = (timeout: number) => ({ config: { timeout } }) as ScheduledTask
const isFree = async (sessionId: string) => {
  const lease = await acquireSessionTurnLease(sessionId, true)
  await lease?.()
  return lease !== null
}

it("waits for the turn that is running and then keeps others waiting", async () => {
  const theirs = await acquireSessionTurnLease("s1")
  const order: string[] = []
  const run = inConversation(task(60_000), "s1", new AbortController().signal, async () => {
    order.push("ran")
    expect(await isFree("s1")).toBe(false)
    return "done"
  })
  await pause()
  order.push("theirs ended")
  await theirs!()
  await expect(run).resolves.toBe("done")
  expect(order).toEqual(["theirs ended", "ran"])
  await pause()
  expect(await isFree("s1")).toBe(true)
})

it("gives up after the task's time limit without having run, and leaves nothing held", async () => {
  const theirs = await acquireSessionTurnLease("s2")
  const work = jest.fn()
  await expect(inConversation(task(20), "s2", new AbortController().signal, work)).rejects.toThrow(
    "still busy with another turn"
  )
  expect(work).not.toHaveBeenCalled()
  await theirs!()
  await pause()
  expect(await isFree("s2")).toBe(true)
})

it("stops waiting when the run is stopped, with the reason of the stop", async () => {
  const theirs = await acquireSessionTurnLease("s3")
  const stop = new AbortController()
  const waiting = takeConversation("s3", stop.signal)
  stop.abort("scheduler-stopped")
  await expect(waiting).rejects.toBe("scheduler-stopped")
  await theirs!()
  await pause()
  expect(await isFree("s3")).toBe(true)
})

it("frees the conversation when the work fails", async () => {
  await expect(
    inConversation(task(60_000), "s4", new AbortController().signal, async () => {
      throw new Error("no model")
    })
  ).rejects.toThrow("no model")
  await pause()
  expect(await isFree("s4")).toBe(true)
})

it("falls back to the default time limit for a task without one", () => {
  expect(conversationWaitMs({} as ScheduledTask)).toBe(300_000)
  expect(conversationWaitMs(task(1_000))).toBe(1_000)
})
