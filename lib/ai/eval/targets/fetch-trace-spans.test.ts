jest.mock("./trace-persistence", () => ({
  waitForEvalTracePersistence: jest.fn(async () => undefined),
}))
jest.mock("@/lib/db/agent-traces", () => ({
  queryByTrace: jest.fn(async () => [{ id: "span-1", traceId: "tr-1", startTime: 1 }]),
}))

import { waitForEvalTracePersistence } from "./trace-persistence"
import { queryByTrace } from "@/lib/db/agent-traces"
import { fetchEvalSpansByTrace } from "./fetch-trace-spans"

describe("fetchEvalSpansByTrace", () => {
  it("flushes trace persistence and queries fallback traces when no scope is supplied", async () => {
    const spans = await fetchEvalSpansByTrace("tr-1")
    expect(waitForEvalTracePersistence).toHaveBeenCalled()
    expect(queryByTrace).toHaveBeenCalledWith("tr-1")
    expect(spans).toHaveLength(1)
  })

  it("queries scoped agentTraces via [traceId+startTime] and asserts scope active", async () => {
    const assertActive = jest.fn()
    const toArray = jest.fn(async () => [{ id: "scoped-1", traceId: "tr-2", startTime: 2 }])
    const between = jest.fn(() => ({ toArray }))
    const where = jest.fn(() => ({ between }))
    const spans = await fetchEvalSpansByTrace("tr-2", {
      assertActive,
      db: { agentTraces: { where } },
    } as never)
    expect(assertActive).toHaveBeenCalledTimes(3)
    expect(where).toHaveBeenCalledWith("[traceId+startTime]")
    expect(spans).toEqual([{ id: "scoped-1", traceId: "tr-2", startTime: 2 }])
  })
})
