/** @jest-environment jsdom */
import { act, render } from "@testing-library/react"

const mockPass = jest.fn(async () => [])
jest.mock("@/lib/inbound/materializer", () => ({
  runMaterializationPass: () => mockPass(),
}))

import { useAccountStore } from "@/stores/account/account-store"
import { InboundMaterializationInitializer } from "./inbound-materialization-initializer"

beforeEach(() => {
  jest.useFakeTimers()
  mockPass.mockClear()
  useAccountStore.setState({ unlockedAccountId: null })
})
afterEach(() => jest.useRealTimers())

it("finishes accepted drafts at boot and keeps checking until it unmounts", () => {
  useAccountStore.setState({ unlockedAccountId: "a1" })
  const view = render(<InboundMaterializationInitializer />)
  expect(mockPass).toHaveBeenCalledTimes(1)
  act(() => void jest.advanceTimersByTime(5 * 60_000))
  expect(mockPass).toHaveBeenCalledTimes(2)
  view.unmount()
  act(() => void jest.advanceTimersByTime(10 * 60_000))
  expect(mockPass).toHaveBeenCalledTimes(2)
})

it("waits for an unlocked account, which owns the queue", () => {
  render(<InboundMaterializationInitializer />)
  expect(mockPass).not.toHaveBeenCalled()
  act(() => useAccountStore.setState({ unlockedAccountId: "a1" }))
  expect(mockPass).toHaveBeenCalledTimes(1)
})
