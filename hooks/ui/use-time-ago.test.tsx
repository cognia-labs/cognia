/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"

import { useTimeAgo } from "./use-time-ago"

let mockNow = new Date("2026-12-26T12:00:00Z")
const mockUseNow = jest.fn((_options: { updateInterval: number }) => mockNow)
const mockRelativeTime = jest.fn(
  (at: number, now: Date) => `${(now.getTime() - at) / 60_000} minutes ago`
)
// The ESM next-intl does not load under Jest, so this pins what it is given.
jest.mock("next-intl", () => ({
  useFormatter: () => ({ relativeTime: mockRelativeTime }),
  useNow: (options: { updateInterval: number }) => mockUseNow(options),
}))

beforeEach(() => {
  mockNow = new Date("2026-12-26T12:00:00Z")
  jest.clearAllMocks()
})

it("always counts from a reference time that keeps moving", () => {
  const { result, rerender } = renderHook(() => useTimeAgo())
  const at = mockNow.getTime() - 3 * 60_000
  expect(result.current(at)).toBe("3 minutes ago")
  expect(result.current(new Date(at))).toBe("3 minutes ago")
  expect(mockUseNow).toHaveBeenCalledWith({ updateInterval: 60_000 })
  mockNow = new Date(mockNow.getTime() + 60_000)
  rerender()
  expect(result.current(at)).toBe("4 minutes ago")
})

it("reads an instant ahead of this clock as now, not as the future", () => {
  const { result } = renderHook(() => useTimeAgo())
  expect(result.current(mockNow.getTime() + 40_000)).toBe("0 minutes ago")
  expect(mockRelativeTime).toHaveBeenLastCalledWith(mockNow.getTime(), mockNow)
})
