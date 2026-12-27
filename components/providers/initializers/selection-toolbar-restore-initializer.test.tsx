/**
 * @jest-environment jsdom
 */
import { render, waitFor } from "@testing-library/react"

import { SelectionToolbarRestoreInitializer } from "./selection-toolbar-restore-initializer"

const ensureBootCapabilityMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/boot/capabilities", () => ({
  ensureBootCapability: (...args: unknown[]) => ensureBootCapabilityMock(...args),
}))

const restoreMock = jest.fn()
jest.mock("@/lib/selection/toolbar-lifecycle", () => ({
  restoreSelectionToolbar: (...args: unknown[]) => restoreMock(...args),
}))

const warnMock = jest.fn()
jest.mock("@cognia/logging", () => ({
  loggers: { native: { warn: (...args: unknown[]) => warnMock(...args) } },
}))

beforeEach(() => {
  jest.clearAllMocks()
  restoreMock.mockResolvedValue(null)
})

it("restores the toolbar once its own host listeners are ready", () => {
  render(<SelectionToolbarRestoreInitializer />)
  const [ready] = restoreMock.mock.calls[0]
  expect(ensureBootCapabilityMock).not.toHaveBeenCalled()
  void ready()
  expect(ensureBootCapabilityMock).toHaveBeenCalledWith("selection-toolbar-host")
})

it("cancels a restore that is still waiting when it unmounts", () => {
  const { unmount } = render(<SelectionToolbarRestoreInitializer />)
  const [, signal] = restoreMock.mock.calls[0] as [unknown, AbortSignal]
  expect(signal.aborted).toBe(false)
  unmount()
  expect(signal.aborted).toBe(true)
})

it("records why a restore failed", async () => {
  restoreMock.mockRejectedValue(new Error("permission revoked"))
  render(<SelectionToolbarRestoreInitializer />)
  await waitFor(() =>
    expect(warnMock).toHaveBeenCalledWith(expect.any(String), {
      error: "Error: permission revoked",
    })
  )
})
