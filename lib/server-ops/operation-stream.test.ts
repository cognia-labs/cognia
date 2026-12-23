import { OpsError, type Operation, type OperationEvent, type OpsEventStream } from "./client"
import {
  followOperationStream,
  isTerminalOperation,
  pollOperationUpdates,
  type OperationUpdate,
} from "./operation-stream"

const event = (id: number, operationId = `op-${id}`): OperationEvent => ({
  id,
  operationId,
  targetId: "production",
  state: "executing",
  timestamp: "2026-08-11T10:00:00Z",
  message: "working",
})

const operation = (id: string): Operation => ({
  id,
  targetId: "production",
  kind: "deploy",
  state: "executing",
  request: {},
  result: null,
  error: null,
  createdBy: "user",
  createdAt: "2026-08-11T10:00:00Z",
  updatedAt: "2026-08-11T10:00:00Z",
})

const noSleep = () => Promise.resolve()
/** A controller whose history holds nothing. */
const history = (items: Operation[] = []) => jest.fn(async () => ({ items }))
const ids = (onUpdate: jest.Mock<void, [OperationUpdate]>) =>
  onUpdate.mock.calls.flatMap(([update]) => update.operations.map(({ id }) => id))

describe("followOperationStream", () => {
  const setup = (
    streams: ((options: Parameters<OpsEventStream>[0]) => AsyncGenerator<OperationEvent>)[]
  ) => {
    const controller = new AbortController()
    const cursors: (number | undefined)[] = []
    const states: string[] = []
    const client = {
      streamEvents: jest.fn((options: Parameters<OpsEventStream>[0]) => {
        cursors.push(options.lastEventId)
        return streams[Math.min(cursors.length, streams.length) - 1]!(options)
      }),
      getOperation: jest.fn(async (id: string) => operation(id)),
      listOperations: history(),
    }
    const options = {
      signal: controller.signal,
      known: () => [],
      onUpdate: jest.fn<void, [OperationUpdate]>(),
      onError: jest.fn(),
      onState: (state: string) => states.push(state),
      sleep: jest.fn(noSleep),
    }
    return { controller, client, options, cursors, states }
  }

  it("hydrates operations and resumes from the latest event id after reconnecting", async () => {
    const run = setup([
      async function* ({ onOpen }) {
        onOpen?.()
        yield event(2)
        throw new Error("connection reset")
      },
      async function* () {
        yield event(3)
      },
      async function* () {
        run.controller.abort()
      },
    ])
    await followOperationStream(run.client, run.options)

    expect(run.cursors).toEqual([undefined, 2, 3])
    expect(ids(run.options.onUpdate)).toEqual(["op-2", "op-3"])
  })

  it("retries a terminal event from the last applied cursor after a failed detail read", async () => {
    const terminal = { ...event(5), state: "succeeded" as const }
    const run = setup([
      async function* () {
        yield event(4)
        yield terminal
      },
      async function* () {
        yield terminal
      },
      async function* () {
        run.controller.abort()
      },
    ])
    run.client.getOperation
      .mockResolvedValueOnce(operation("op-4"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ ...operation("op-5"), state: "succeeded" })
    await followOperationStream(run.client, run.options)

    expect(run.cursors).toEqual([undefined, 4, 5])
    expect(run.options.onUpdate.mock.calls.map(([update]) => update.finishedTargets)).toEqual([
      [],
      ["production"],
    ])
  })

  it("reads a busy operation once per read, not once per event (O06)", async () => {
    const reads: PromiseWithResolvers<void>[] = []
    const run = setup([
      async function* () {
        // Forty transitions of one operation and one of another, all while the
        // first read is under way.
        for (let id = 1; id <= 40; id++) yield event(id, "busy")
        yield event(41, "other")
        yield { ...event(42, "busy"), state: "succeeded" as const }
        for (let read = 0; read < 3; read++) {
          while (!reads[read]) await Promise.resolve()
          reads[read]!.resolve()
        }
      },
      async function* () {
        run.controller.abort()
      },
    ])
    run.client.getOperation.mockImplementation(async (id) => {
      const gate = Promise.withResolvers<void>()
      reads.push(gate)
      await gate.promise
      return operation(id)
    })
    await followOperationStream(run.client, run.options)

    // The waiting one keeps its turn, and nobody else's turn is taken.
    expect(run.client.getOperation.mock.calls).toEqual([["busy"], ["busy"], ["other"]])
    expect(run.options.onUpdate.mock.calls.map(([update]) => update.finishedTargets)).toEqual([
      [],
      ["production"],
      [],
    ])
    expect(run.cursors).toEqual([undefined, 42])
  })

  it("never moves the cursor past an operation it has not published", async () => {
    const run = setup([
      async function* () {
        yield event(1, "a")
        yield event(2, "b")
        yield event(3, "a")
      },
      async function* () {
        run.controller.abort()
      },
    ])
    // `a` is published at event 1, then `b` cannot be read: 2 must be replayed
    // even though the later event 3 has been seen.
    run.client.getOperation
      .mockResolvedValueOnce(operation("a"))
      .mockRejectedValueOnce(new Error("offline"))
    await followOperationStream(run.client, run.options)
    expect(run.cursors).toEqual([undefined, 1])
  })

  it("opens after the snapshot without hydrating historical events or skipping a failed snapshot", async () => {
    const run = setup([
      async function* ({ lastEventId = 0 }) {
        for (let id = lastEventId + 1; id <= 50001; id++) yield event(id)
      },
      async function* () {
        run.controller.abort()
      },
    ])
    const readSnapshot = jest
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(50000)
    await followOperationStream(run.client, { ...run.options, readSnapshot })
    expect(readSnapshot).toHaveBeenCalledTimes(2)
    expect(run.client.getOperation.mock.calls).toEqual([["op-50001"]])
  })

  it("is live when the controller accepts the stream, not when an event arrives (O09)", async () => {
    const run = setup([
      async function* ({ onOpen }) {
        expect(run.states).toEqual(["connecting"])
        onOpen?.()
        // Quiet, then a clean end.
      },
      async function* ({ onOpen }) {
        expect(run.states).toEqual(["connecting", "live", "reconnecting"])
        onOpen?.()
        run.controller.abort()
      },
    ])
    await followOperationStream(run.client, run.options)
    expect(run.states).toEqual(["connecting", "live", "reconnecting", "live"])
    expect(run.options.onError).not.toHaveBeenCalled()
  })

  it.each([401, 403])(
    "stops at a %i instead of asking again with the same token",
    async (status) => {
      const refusal = new OpsError("invalid_access_token", status, "refused")
      const run = setup([
        async function* () {
          throw refusal
        },
      ])
      await followOperationStream(run.client, run.options)
      expect(run.states).toEqual(["connecting", "refused"])
      expect(run.options.onError).toHaveBeenCalledWith(refusal)
      expect(run.client.streamEvents).toHaveBeenCalledTimes(1)
    }
  )

  it("reads the history while no stream opens, so other devices' work still appears", async () => {
    const run = setup([
      async function* () {
        throw new TypeError("Failed to fetch")
      },
    ])
    run.client.listOperations.mockResolvedValue({ items: [operation("elsewhere")] })
    run.options.sleep.mockImplementation(async () => run.controller.abort())
    await followOperationStream(run.client, run.options)
    expect(ids(run.options.onUpdate)).toEqual(["elsewhere"])
  })

  it("backs off while attempts fail, and starts over after a connection that lasted", async () => {
    let now = 0
    const clock = jest.spyOn(Date, "now").mockImplementation(() => now)
    const refused = async function* (): AsyncGenerator<OperationEvent> {
      throw new Error("offline")
    }
    const run = setup([
      refused,
      refused,
      async function* ({ onOpen }) {
        onOpen?.()
        now += 60_000
      },
      refused,
    ])
    run.options.sleep.mockImplementation(async () => {
      if (run.options.sleep.mock.calls.length === 4) run.controller.abort()
    })
    try {
      await followOperationStream(run.client, run.options)
      expect(run.options.sleep.mock.calls).toEqual([[1000], [2000], [1000], [2000]])
    } finally {
      clock.mockRestore()
    }
  })

  it("publishes nothing once the caller has stopped", async () => {
    const run = setup([
      async function* () {
        yield event(1)
        yield event(2)
      },
    ])
    run.options.onUpdate.mockImplementation(() => run.controller.abort())
    await followOperationStream(run.client, run.options)
    expect(run.options.onUpdate).toHaveBeenCalledTimes(1)
    expect(run.states).toEqual(["connecting"])
  })

  it("suppresses an abort error raised by the stream itself", async () => {
    const run = setup([
      async function* () {
        run.controller.abort()
        throw new Error("aborted")
      },
    ])
    await followOperationStream(run.client, run.options)
    expect(run.options.onError).not.toHaveBeenCalled()
  })
})

describe("pollOperationUpdates", () => {
  const poll = (
    client: Partial<Record<"listOperations" | "getOperation", jest.Mock>>,
    known: Operation[] = [],
    ticks = 1
  ) => {
    const controller = new AbortController()
    const onUpdate = jest.fn<void, [OperationUpdate]>()
    const onError = jest.fn()
    const onState = jest.fn()
    const sleep = jest.fn(async (_ms: number) => {
      if (sleep.mock.calls.length > ticks) controller.abort()
    })
    const done = pollOperationUpdates(
      { listOperations: history(), getOperation: jest.fn(), ...client },
      { signal: controller.signal, known: () => known, onUpdate, onError, onState, sleep }
    )
    return { controller, done, onUpdate, onError, onState, sleep }
  }

  it("finds work started on another device, and skips what has not changed (O08)", async () => {
    const seen = operation("seen")
    const moved = operation("moved")
    const run = poll(
      {
        listOperations: history([
          operation("elsewhere"),
          { ...moved, state: "succeeded", updatedAt: "2026-08-11T10:05:00Z" },
          seen,
        ]),
      },
      [seen, moved]
    )
    await run.done
    expect(ids(run.onUpdate)).toEqual(["elsewhere", "moved"])
    expect(run.onUpdate.mock.calls[0]![0].finishedTargets).toEqual(["production"])
    expect(run.onState.mock.calls).toEqual([["polling"]])
  })

  it("reads an unfinished operation the newest page no longer holds", async () => {
    const getOperation = jest.fn(async (id: string) => {
      if (id === "broken") throw new Error("gone")
      return operation(id)
    })
    const finished = { ...operation("finished"), state: "succeeded" as const }
    const run = poll({ getOperation }, [operation("broken"), finished, operation("old")])
    await run.done
    // One unreachable operation must not stop its neighbours from updating.
    expect(getOperation.mock.calls).toEqual([["broken"], ["old"]])
    expect(ids(run.onUpdate)).toEqual(["old"])
    expect(run.onError).toHaveBeenCalledTimes(1)
  })

  it("reads less often while nothing is in flight", async () => {
    const idle = poll({}, [{ ...operation("done"), state: "succeeded" }])
    await idle.done
    const busy = poll({ getOperation: jest.fn(async (id) => operation(id)) }, [operation("busy")])
    await busy.done
    expect([idle.sleep.mock.calls[0], busy.sleep.mock.calls[0]]).toEqual([[20_000], [5_000]])
  })

  it.each(["listOperations", "getOperation"] as const)(
    "drops an answer to %s that arrives after the target changed (O07)",
    async (method) => {
      const answer = jest.fn(async () => {
        run.controller.abort()
        return method === "listOperations" ? { items: [operation("late")] } : operation("late")
      })
      const run = poll({ [method]: answer }, [operation("late")])
      await run.done
      expect(answer).toHaveBeenCalledTimes(1)
      expect(run.onUpdate).not.toHaveBeenCalled()
    }
  )

  it("keeps going after a failed read, and stops at a refusal", async () => {
    const listOperations = jest
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new OpsError("invalid_access_token", 401, "refused"))
    const run = poll({ listOperations }, [], 5)
    await run.done
    expect(listOperations).toHaveBeenCalledTimes(2)
    expect(run.onState.mock.calls).toEqual([["polling"], ["refused"]])
  })
})

describe("isTerminalOperation", () => {
  it("treats every finished state as terminal, including a rollback failure", () => {
    // `rollback_failed` is the trap: it reads like something still in flight,
    // but the controller sends no further updates for it, so a poller that
    // kept it pending would spin forever.
    for (const state of [
      "succeeded",
      "failed",
      "rolled_back",
      "rollback_failed",
      "cancelled",
    ] as const) {
      expect(isTerminalOperation({ ...operation("op"), state })).toBe(true)
    }
    for (const state of ["queued", "validating", "preparing", "executing", "verifying"] as const) {
      expect(isTerminalOperation({ ...operation("op"), state })).toBe(false)
    }
  })
})
