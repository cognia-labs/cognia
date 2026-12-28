import {
  __resetOwnerTurnLinesForTesting,
  admitOwnerTurn,
  type OwnerTurnLineDeps,
} from "./host-state-turn-line"

/** A conversation whose running turn and turn ends the test drives. */
function conversation() {
  let running = false
  const listeners = new Set<() => void>()
  const deps: OwnerTurnLineDeps = {
    turnRunning: jest.fn(async () => running),
    watchTurnEnds: jest.fn(async (_sessionId: string, onEnd: () => void) => {
      listeners.add(onEnd)
      return () => listeners.delete(onEnd)
    }),
    pollMs: 1,
  }
  return {
    deps,
    setRunning: (value: boolean) => {
      running = value
    },
    /** The runtime reports the end of the turn it was running. */
    endTurn: () => {
      for (const listener of [...listeners]) listener()
    },
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

beforeEach(() => __resetOwnerTurnLinesForTesting())

it("starts at once when nothing runs in the conversation", async () => {
  const { deps } = conversation()
  const start = jest.fn(async () => undefined)
  const admission = await admitOwnerTurn("s1", start, deps)
  await admission.started
  expect(admission.queued).toBe(false)
  expect(start).toHaveBeenCalledWith(false)
})

it("holds a send behind a turn it did not start until the Host records that turn over", async () => {
  const chat = conversation()
  chat.setRunning(true)
  const start = jest.fn(async () => undefined)
  const admission = await admitOwnerTurn("s1", start, chat.deps)
  expect(admission.queued).toBe(true)
  await settle()
  expect(start).not.toHaveBeenCalled()
  chat.setRunning(false)
  await admission.started
  expect(start).toHaveBeenCalledWith(true)
})

it("starts sends in order, each once the turn before it has ended, never merged", async () => {
  const chat = conversation()
  const order: string[] = []
  const first = await admitOwnerTurn(
    "s1",
    async () => {
      order.push("first")
    },
    chat.deps
  )
  const second = await admitOwnerTurn(
    "s1",
    async (waited) => {
      order.push(`second:${waited}`)
    },
    chat.deps
  )
  const third = await admitOwnerTurn(
    "s1",
    async () => {
      order.push("third")
    },
    chat.deps
  )
  expect([first.queued, second.queued, third.queued]).toEqual([false, true, true])
  await first.started
  await settle()
  // The first turn's start is not on record yet; its end has not come either.
  expect(order).toEqual(["first"])
  chat.endTurn()
  await second.started
  await settle()
  expect(order).toEqual(["first", "second:true"])
  chat.endTurn()
  await third.started
  expect(order).toEqual(["first", "second:true", "third"])
})

it("keeps other conversations apart", async () => {
  const chat = conversation()
  await admitOwnerTurn("s1", async () => undefined, chat.deps)
  const other = await admitOwnerTurn("s2", async () => undefined, chat.deps)
  expect(other.queued).toBe(false)
  await other.started
})

it("frees the line when a send never reaches the runtime", async () => {
  const chat = conversation()
  const failed = await admitOwnerTurn(
    "s1",
    async () => {
      throw new Error("send refused")
    },
    chat.deps
  )
  await expect(failed.started).rejects.toThrow("send refused")
  const next = jest.fn(async () => undefined)
  const admission = await admitOwnerTurn("s1", next, chat.deps)
  await admission.started
  expect(next).toHaveBeenCalledTimes(1)
})

it("frees the line when its turn ends before the send even returns", async () => {
  const chat = conversation()
  const quick = await admitOwnerTurn(
    "s1",
    async () => {
      chat.endTurn()
    },
    chat.deps
  )
  await quick.started
  const next = jest.fn(async () => undefined)
  const admission = await admitOwnerTurn("s1", next, chat.deps)
  await admission.started
  expect(next).toHaveBeenCalledTimes(1)
})

it("fails the admission when the Host's record cannot be read", async () => {
  const chat = conversation()
  jest.mocked(chat.deps.turnRunning).mockRejectedValueOnce(new Error("ledger closed"))
  await expect(admitOwnerTurn("s1", async () => undefined, chat.deps)).rejects.toThrow(
    "ledger closed"
  )
  const admission = await admitOwnerTurn("s1", async () => undefined, chat.deps)
  expect(admission.queued).toBe(false)
  await admission.started
})

it("rejects with a bounded timeout instead of deadlocking when an external turn stalls", async () => {
  const chat = conversation()
  jest.mocked(chat.deps.turnRunning).mockResolvedValue(true)
  const admission = await admitOwnerTurn("s-stuck", async () => undefined, {
    ...chat.deps,
    pollMs: 5,
    maxWaitMs: 20,
  })
  expect(admission.queued).toBe(true)
  await expect(admission.started).rejects.toThrow("timed out waiting for running turn")
})

it("runs a send's preparation in line, without making its caller wait for it", async () => {
  const chat = conversation()
  const order: string[] = []
  let prepared = () => {}
  const admission = await admitOwnerTurn(
    "s1",
    async (waited) => void order.push(`start:${waited}`),
    chat.deps,
    async () => {
      order.push("prepare")
      await new Promise<void>((resolve) => (prepared = resolve))
    }
  )
  expect(admission.queued).toBe(true)
  await settle()
  expect(order).toEqual(["prepare"])

  // A turn typed on the Host while the send is prepared is not cut short, and
  // its end does not free the line for the send after this one.
  chat.setRunning(true)
  prepared()
  await settle()
  expect(order).toEqual(["prepare"])
  chat.endTurn()
  const next = jest.fn(async () => undefined)
  await admitOwnerTurn("s1", next, chat.deps)
  chat.setRunning(false)
  await admission.started
  expect(order).toEqual(["prepare", "start:true"])
  await settle()
  expect(next).not.toHaveBeenCalled()
  chat.endTurn()
  await settle()
  expect(next).toHaveBeenCalledTimes(1)
})

it("frees the line when the preparation fails, and never starts that send", async () => {
  const chat = conversation()
  const start = jest.fn(async () => undefined)
  const admission = await admitOwnerTurn("s1", start, chat.deps, async () => {
    throw new Error("setup failed")
  })
  await expect(admission.started).rejects.toThrow("setup failed")
  expect(start).not.toHaveBeenCalled()
  const next = jest.fn(async () => undefined)
  await (
    await admitOwnerTurn("s1", next, chat.deps)
  ).started
  expect(next).toHaveBeenCalledTimes(1)
})

describe("a send ended while it waits", () => {
  const stopped = new Error("stopped")

  it("leaves the line at once, and the next send keeps its place behind the first", async () => {
    const chat = conversation()
    await (
      await admitOwnerTurn("s1", async () => undefined, chat.deps)
    ).started
    const stop = new AbortController()
    const start = jest.fn(async () => undefined)
    const second = await admitOwnerTurn("s1", start, { ...chat.deps, signal: stop.signal })
    const next = jest.fn(async () => undefined)
    const third = await admitOwnerTurn("s1", next, chat.deps)

    stop.abort(stopped)
    await expect(second.started).rejects.toBe(stopped)
    await settle()
    expect(next).not.toHaveBeenCalled()

    chat.endTurn()
    await third.started
    expect(next).toHaveBeenCalledTimes(1)
    expect(start).not.toHaveBeenCalled()
  })

  it("prepares nothing once it was ended", async () => {
    const chat = conversation()
    chat.setRunning(true)
    const stop = new AbortController()
    const prepare = jest.fn(async () => undefined)
    const start = jest.fn(async () => undefined)
    const send = await admitOwnerTurn("s1", start, { ...chat.deps, signal: stop.signal }, prepare)
    stop.abort(stopped)
    chat.setRunning(false)
    await expect(send.started).rejects.toBe(stopped)
    expect(prepare).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
  })

  it("does not start when it was ended during the last look for a running turn", async () => {
    const chat = conversation()
    const stop = new AbortController()
    let look = () => {}
    const start = jest.fn(async () => undefined)
    const send = await admitOwnerTurn(
      "s1",
      start,
      { ...chat.deps, signal: stop.signal },
      async () => {
        jest
          .mocked(chat.deps.turnRunning)
          .mockImplementationOnce(
            () => new Promise<boolean>((resolve) => (look = () => resolve(false)))
          )
      }
    )
    await settle()
    stop.abort(stopped)
    look()
    await expect(send.started).rejects.toBe(stopped)
    expect(start).not.toHaveBeenCalled()
  })

  it("says when it waits behind another turn and when it does not", async () => {
    const chat = conversation()
    chat.setRunning(true)
    const setWaiting = jest.fn()
    const send = await admitOwnerTurn("s1", async () => undefined, { ...chat.deps, setWaiting })
    await settle()
    expect(setWaiting).toHaveBeenLastCalledWith(true)
    chat.setRunning(false)
    await send.started
    expect(setWaiting).toHaveBeenLastCalledWith(false)
  })
})
