import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { createJoinWaits, JoinTimeoutError, joinTimeoutMs } from "./join-wait"

const join = (params: Record<string, unknown>, type = "flow.join") =>
  ({ id: "j", type, data: { label: "j", params } }) as WorkflowNode

describe("join waits", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it("runs one clock per join, from the first start", async () => {
    const waits = createJoinWaits()
    waits.start("a", 100)
    jest.advanceTimersByTime(60)
    waits.start("a", 100)
    const expiry = waits.nextExpiry()
    jest.advanceTimersByTime(40)
    await expiry
    expect(waits.expired("a")).toBe(true)
    expect(waits.expired("b")).toBe(false)
  })

  it("announces a second expiry to a scheduler that asks again", async () => {
    const waits = createJoinWaits()
    waits.start("a", 10)
    waits.start("b", 20)
    const first = waits.nextExpiry()
    jest.advanceTimersByTime(10)
    await first
    const second = waits.nextExpiry()
    jest.advanceTimersByTime(10)
    await second
    expect(waits.expired("b")).toBe(true)
  })

  it("never expires after it was disposed", () => {
    const waits = createJoinWaits()
    waits.start("a", 10)
    waits.dispose()
    jest.advanceTimersByTime(50)
    expect(waits.expired("a")).toBe(false)
  })

  it("reads a limit only from a join, and only a positive one", () => {
    expect(joinTimeoutMs(join({ timeoutMs: 15 }))).toBe(15)
    expect(joinTimeoutMs(join({ timeoutMs: 0 }))).toBe(0)
    expect(joinTimeoutMs(join({}))).toBe(0)
    expect(joinTimeoutMs(join({ timeoutMs: 15 }, "flow.wait"))).toBe(0)
    expect(joinTimeoutMs(undefined)).toBe(0)
  })

  it("names the branches that did not arrive and is never retried", () => {
    const error = new JoinTimeoutError("j", 15, ["slow", "slower"])
    expect(error.message).toContain("slow, slower")
    expect(error).toMatchObject({ code: "join_timeout", retryable: false })
  })
})
