import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type {
  ConnectorCallbackDecision,
  ConnectorCallbackEvent,
} from "@cognia/plugin-contract/types/connectors/interaction"

type Hooks = { onAccepted: () => void; afterAccepted: () => Promise<void> }
let mockHooks: Hooks | undefined
const mockDispatch = jest.fn()
jest.mock("@/lib/connectors/bus", () => ({
  getBus: () => ({ dispatchConnectorCallback: mockDispatch }),
  registerInboundAcceptanceHook: (_event: unknown, hooks: Hooks) => {
    mockHooks = hooks
  },
}))

import { createArrivalOrder, handOver, handOverClick, untilTaken } from "./hand-over"

const event = { messageId: "m" } as NormalizedInboundEvent
const deferred = <T = void>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("handOver", () => {
  it("is done once the message is on disk, before its attachments are fetched", async () => {
    const download = deferred()
    const enrich = jest.fn(() => download.promise)
    const emit = jest.fn(async () => {
      mockHooks!.onAccepted()
      await mockHooks!.afterAccepted()
    })
    await handOver({ emit }, event, { enrich })
    expect(enrich).toHaveBeenCalledWith(event)
    download.resolve()
  })

  it("asks again where the platform would not, and gives up when stopped", async () => {
    jest.useFakeTimers()
    try {
      const emit = jest
        .fn<Promise<void>, [NormalizedInboundEvent]>()
        .mockRejectedValueOnce(new Error("busy"))
        .mockRejectedValueOnce(new Error("busy"))
        .mockResolvedValue(undefined)
      const enrich = async () => {}
      const done = handOver({ emit }, event, { enrich, mayRetry: () => true })
      await jest.advanceTimersByTimeAsync(250 + 500)
      await done
      expect(emit).toHaveBeenCalledTimes(3)

      emit.mockClear().mockRejectedValue(new Error("down"))
      await expect(handOver({ emit }, event, { enrich })).rejects.toThrow("down")
      expect(emit).toHaveBeenCalledTimes(1)

      let running = true
      const stopped = handOver({ emit }, event, { enrich, mayRetry: () => running })
      const outcome = expect(stopped).rejects.toThrow("down")
      await jest.advanceTimersByTimeAsync(0)
      running = false
      await jest.advanceTimersByTimeAsync(250)
      await outcome
      expect(emit).toHaveBeenCalledTimes(2)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("handOverClick", () => {
  const click = { triggerId: "t" } as ConnectorCallbackEvent
  type Options = { onDecision: (decision: ConnectorCallbackDecision) => void }

  it("asks until the click has an answer and reports only that", async () => {
    jest.useFakeTimers()
    try {
      const accepted: ConnectorCallbackDecision = { status: "accepted", kind: "generic" }
      mockDispatch
        .mockReset()
        .mockResolvedValueOnce("retry")
        .mockImplementationOnce(async (_click: unknown, options: Options) => {
          options.onDecision({ status: "in_flight" })
          return "retry"
        })
        .mockImplementationOnce(async (_click: unknown, options: Options) => {
          options.onDecision(accepted)
          return "terminal"
        })
      const onDecision = jest.fn()
      const done = handOverClick(click, { mayRetry: () => true, onDecision })
      await jest.advanceTimersByTimeAsync(250 + 500)
      await done
      expect(mockDispatch).toHaveBeenCalledTimes(3)
      expect(onDecision.mock.calls).toEqual([[accepted]])
    } finally {
      jest.useRealTimers()
    }
  })

  it("rejects when there is no answer within about a minute", async () => {
    jest.useFakeTimers()
    try {
      mockDispatch.mockReset().mockResolvedValue("retry")
      const outcome = expect(handOverClick(click, { mayRetry: () => true })).rejects.toThrow(
        "could not be recorded"
      )
      await jest.advanceTimersByTimeAsync(70_000)
      await outcome
      expect(mockDispatch).toHaveBeenCalledTimes(9)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("untilTaken", () => {
  it("repeats one delivery until it goes through, or the feed is stopped", async () => {
    jest.useFakeTimers()
    try {
      const take = jest
        .fn<Promise<void>, []>()
        .mockRejectedValueOnce(new Error("busy"))
        .mockResolvedValueOnce(undefined)
      const onFailure = jest.fn()
      const done = untilTaken(new AbortController().signal, take, onFailure)
      await jest.advanceTimersByTimeAsync(250)
      await done
      expect(take).toHaveBeenCalledTimes(2)
      expect(onFailure).toHaveBeenCalledTimes(1)

      const stop = new AbortController()
      take.mockReset().mockRejectedValue(new Error("down"))
      const stopped = untilTaken(stop.signal, take, onFailure)
      await jest.advanceTimersByTimeAsync(0)
      stop.abort()
      await stopped
      expect(take).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  })
})

describe("createArrivalOrder", () => {
  it("delivers one conversation in order and never holds up another", async () => {
    const inOrder = createArrivalOrder()
    const slow = deferred<string>()
    const seen: string[] = []
    const deliver = async (value: string) => void seen.push(value)
    const first = inOrder("a", slow.promise, deliver)
    const second = inOrder("a", Promise.resolve("a2"), deliver)
    await inOrder("b", Promise.resolve("b1"), deliver)
    expect(seen).toEqual(["b1"])
    slow.resolve("a1")
    await Promise.all([first, second])
    expect(seen).toEqual(["b1", "a1", "a2"])
  })

  it("goes on after one that failed, and reports that one", async () => {
    const inOrder = createArrivalOrder()
    const gate = deferred()
    const seen: string[] = []
    const first = inOrder("a", gate.promise, async () => {})
    const failed = inOrder("a", Promise.reject(new Error("unreadable")), async () => {})
    const outcome = expect(failed).rejects.toThrow("unreadable")
    const last = inOrder("a", Promise.resolve("next"), async (value) => void seen.push(value))
    await flush()
    gate.resolve()
    await Promise.all([first, outcome, last])
    expect(seen).toEqual(["next"])
  })
})
