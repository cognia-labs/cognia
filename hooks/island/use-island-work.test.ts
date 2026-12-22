/** @jest-environment jsdom */
import "fake-indexeddb/auto"
import { renderHook, waitFor } from "@testing-library/react"

let tauri = true
jest.mock("@/lib/tauri", () => ({ isTauri: () => tauri }))
const startRunAcknowledgements = jest.fn(async () => undefined)
jest.mock("@/lib/db/run-acknowledgements", () => ({
  startRunAcknowledgements: () => startRunAcknowledgements(),
}))
const loadIslandWork = jest.fn(async () => [{ key: "workflow:w1" }])
jest.mock("@/lib/island/work", () => ({ loadIslandWork: () => loadIslandWork() }))

import { useIslandWorkKey } from "./use-island-work"

beforeEach(() => {
  jest.clearAllMocks()
  tauri = true
})

it("starts tracking and follows the kept runs", async () => {
  const { result } = renderHook(() => useIslandWorkKey())
  expect(result.current).toBe("[]")
  await waitFor(() => expect(result.current).toBe('[{"key":"workflow:w1"}]'))
  expect(startRunAcknowledgements).toHaveBeenCalledTimes(1)
})

it("reads nothing outside the desktop app", async () => {
  tauri = false
  const { result } = renderHook(() => useIslandWorkKey())
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(result.current).toBe("[]")
  expect(loadIslandWork).not.toHaveBeenCalled()
  expect(startRunAcknowledgements).not.toHaveBeenCalled()
})

it("shows nothing when the read fails", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
  loadIslandWork.mockRejectedValue(new Error("closed"))
  const { result } = renderHook(() => useIslandWorkKey())
  await waitFor(() => expect(warn).toHaveBeenCalled())
  expect(result.current).toBe("[]")
  warn.mockRestore()
})
