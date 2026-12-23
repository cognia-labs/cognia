/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

import { useLinkedDecision, useLinkedDecisionStore } from "./linked-decision-store"

beforeEach(() => useLinkedDecisionStore.setState({ bySession: {} }))

it("keeps the last tap of each conversation, and tells two taps apart", () => {
  const { result } = renderHook(() => useLinkedDecision("s1"))
  expect(result.current).toBeNull()

  act(() => useLinkedDecisionStore.getState().link("s2", "run-2:req"))
  expect(result.current).toBeNull()

  act(() => useLinkedDecisionStore.getState().link("s1", "run-1:req"))
  const first = result.current
  expect(first).toEqual({ decisionId: "run-1:req" })

  act(() => useLinkedDecisionStore.getState().link("s1", "run-1:req"))
  expect(result.current).toEqual(first)
  expect(result.current).not.toBe(first)
})
