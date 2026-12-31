import type { ScheduledTask, TaskExecution, TaskExecutorResult } from "@/types/scheduler"
import { schedulerDb, SchedulerDatabase } from "../scheduler-db"
import { resultNotSaved, runWithAgentSend, type AgentSend } from "./agent-send"

const checkpoint = jest.spyOn(SchedulerDatabase.prototype, "checkpointExecution")

beforeEach(() => {
  checkpoint.mockReset().mockResolvedValue(true)
})

afterAll(() => {
  checkpoint.mockRestore()
})

const task = (maxRetries = 2) =>
  ({
    id: "t",
    type: "chat",
    config: { maxRetries, retryDelay: 1, timeout: 1_000 },
  }) as ScheduledTask
const execution = { id: "e", taskId: "t", retryAttempt: 0 } as TaskExecution
const run = (
  work: (send: AgentSend) => Promise<TaskExecutorResult>,
  options: { maxRetries?: number; signal?: AbortSignal } = {}
) =>
  runWithAgentSend(
    task(options.maxRetries),
    execution,
    options.signal ?? new AbortController().signal,
    work
  )

const failed = { success: false, error: "no" }

it("stores the intention before anything can leave, once", async () => {
  const result = await run(async (send) => {
    expect(send.sent).toBe(false)
    await send.begin({ sessionId: "s" })
    await send.begin({ sessionId: "s" })
    expect(send.sent).toBe(true)
    return { success: true }
  })
  expect(result).toEqual({ success: true })
  expect(checkpoint).toHaveBeenCalledTimes(1)
  expect(checkpoint).toHaveBeenCalledWith(execution, { sessionId: "s", promptSent: true })
})

it.each([
  ["another run took the task over", () => checkpoint.mockResolvedValue(false)],
  ["the write failed", () => checkpoint.mockRejectedValue(new Error("quota"))],
])("refuses the hand-over when %s", async (_name, arrange) => {
  arrange()
  await run(async (send) => {
    await expect(send.begin()).rejects.toThrow()
    expect(send.sent).toBe(false)
    return failed
  })
})

it("leaves a failure before the send to the task's retries", async () => {
  await expect(run(async () => failed)).resolves.toEqual(failed)
  await expect(run(async () => Promise.reject(new Error("offline")))).rejects.toThrow("offline")
})

it("makes a failure after the send final, returned or thrown", async () => {
  const sentThen = (end: () => Promise<TaskExecutorResult>) =>
    run(async (send) => {
      await send.begin()
      return end()
    })
  await expect(sentThen(async () => failed)).resolves.toEqual({ ...failed, retryable: false })
  await expect(sentThen(async () => Promise.reject(new Error("lost")))).resolves.toEqual({
    success: false,
    error: "lost",
    retryable: false,
  })
  // A reason that is never retried says so by itself.
  const waiting = { ...failed, terminalReason: "needs-approval" as const }
  await expect(sentThen(async () => waiting)).resolves.toEqual(waiting)
})

it("lets a run the engine refused be tried again", async () => {
  await expect(
    run(async (send) => {
      await send.begin()
      send.withdraw()
      return failed
    })
  ).resolves.toEqual(failed)
})

describe("untilSent", () => {
  it("tries again while nothing was sent, and stops at the first send", async () => {
    const tries: number[] = []
    const result = await run((send) =>
      send.untilSent(async (tryNo) => {
        tries.push(tryNo)
        if (tryNo === 1) throw new Error("no workspace yet")
        await send.begin()
        return failed
      })
    )
    expect(tries).toEqual([1, 2])
    expect(result).toEqual({ ...failed, retryable: false })
  })

  it("fails for good once the retries are used up", async () => {
    const tryOnce = jest.fn(async () => failed)
    await expect(run((send) => send.untilSent(tryOnce))).resolves.toEqual({
      ...failed,
      retryable: false,
    })
    expect(tryOnce).toHaveBeenCalledTimes(3)
  })

  it("does not repeat a refusal that would come again", async () => {
    const tryOnce = jest.fn(async () => ({ ...failed, retryable: false }))
    await run((send) => send.untilSent(tryOnce))
    expect(tryOnce).toHaveBeenCalledTimes(1)
  })

  it("keeps the last failure when it is stopped between two tries", async () => {
    const stop = new AbortController()
    const tryOnce = jest.fn(async () => {
      stop.abort("user-cancelled")
      return failed
    })
    await expect(run((send) => send.untilSent(tryOnce), { signal: stop.signal })).resolves.toEqual({
      ...failed,
      retryable: false,
    })
    expect(tryOnce).toHaveBeenCalledTimes(1)
  })
})

describe("finish", () => {
  it("repeats the closing step alone", async () => {
    const work = jest.fn(async () => undefined)
    const save = jest.fn(async () => "saved").mockRejectedValueOnce(new Error("busy"))
    await run(async (send) => {
      await send.begin()
      await work()
      expect(await send.finish(save)).toBe("saved")
      return { success: true }
    })
    expect(work).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(2)
  })

  it("still keeps finished work when a stop came in, without waiting for another try", async () => {
    const signal = AbortSignal.abort("user-cancelled")
    await run(
      async (send) => {
        await expect(send.finish(async () => "saved")).resolves.toBe("saved")
        const save = jest.fn(async () => Promise.reject(new Error("busy")))
        await expect(send.finish(save)).rejects.toThrow("busy")
        expect(save).toHaveBeenCalledTimes(1)
        return { success: true }
      },
      { signal }
    )
  })
})

it("keeps the finished work's output beside the mark", async () => {
  await run(async (send) => {
    await send.keep({ finalResponse: "done" })
    return { success: true }
  })
  expect(checkpoint).toHaveBeenCalledWith(execution, { finalResponse: "done", promptSent: true })
})

it("says the work finished and was not saved, with what the agent handed back", () => {
  expect(resultNotSaved(new Error("disk full"), { text: "done" })).toEqual({
    success: false,
    terminalReason: "result-not-saved",
    error: "The work finished, but its result could not be saved: disk full",
    output: { text: "done" },
  })
})

it("runs on the account it started in", async () => {
  const pinned = jest.spyOn(schedulerDb, "pinned")
  await run(async (send) => {
    await send.begin()
    return { success: true }
  })
  expect(pinned).toHaveBeenCalledTimes(1)
  pinned.mockRestore()
})
