/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"
import { useAcknowledgeRun } from "./use-acknowledge-run"

const acknowledgeRuns = jest.fn(async (_keys: string[]) => undefined)
jest.mock("@/lib/db/run-acknowledgements", () => ({
  acknowledgeRuns: (keys: string[]) => acknowledgeRuns(keys),
}))

it("records finished work once, and a later finish again", () => {
  const { rerender } = renderHook(
    ({ id, at }: { id: string | null; at: number | undefined }) => useAcknowledgeRun(id, at),
    { initialProps: { id: null as string | null, at: 5 as number | undefined } }
  )
  rerender({ id: "workflow:w1", at: undefined })
  expect(acknowledgeRuns).not.toHaveBeenCalled()
  rerender({ id: "workflow:w1", at: 5 })
  rerender({ id: "workflow:w1", at: 5 })
  expect(acknowledgeRuns.mock.calls).toEqual([[["workflow:w1"]]])
  rerender({ id: "workflow:w1", at: 9 })
  expect(acknowledgeRuns).toHaveBeenCalledTimes(2)
})
