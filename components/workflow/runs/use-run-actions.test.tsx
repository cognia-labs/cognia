/**
 * @jest-environment jsdom
 */
import { renderHook } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"

import enMessages from "@/i18n/messages/en.json"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), message: jest.fn(), warning: jest.fn() },
}))
let mockAuthority: "local" | "host" = "local"
jest.mock("@/lib/workflow/remote/write-authority", () => ({
  workflowWriteAuthority: () => mockAuthority,
}))
const mockCancel = jest.fn()
const mockDelete = jest.fn()
jest.mock("@/lib/workflow/remote/host-runs", () => ({
  cancelRunWhereItRuns: (...args: unknown[]) => mockCancel(...args),
  deleteRunHistory: (...args: unknown[]) => mockDelete(...args),
}))

import { useRunActions } from "./use-run-actions"

const actions = () =>
  renderHook(() => useRunActions(), {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        {children}
      </NextIntlClientProvider>
    ),
  }).result.current

beforeEach(() => {
  jest.clearAllMocks()
  mockAuthority = "local"
})

// Any accepted request used to read "Run cancelled.", one without effect too.
it.each([
  ["cancelled", "success", "Run cancelled"],
  ["requested", "message", "Asked the run to stop"],
  ["ended", "message", "Nothing was cancelled"],
] as const)("says a cancel was %s", async (outcome, kind, text) => {
  mockCancel.mockResolvedValueOnce(outcome)
  await actions().cancelRun("r1", "why")
  expect(mockCancel).toHaveBeenCalledWith("r1", "why")
  expect(toast[kind]).toHaveBeenCalledWith(expect.stringContaining(text))
  if (kind !== "success") expect(toast.success).not.toHaveBeenCalled()
})

it("claims neither a cancel nor a delete the host did not confirm", async () => {
  mockAuthority = "host"
  mockCancel.mockRejectedValueOnce(new Error("offline"))
  await actions().cancelRun("r1", "why")
  expect(toast.error).toHaveBeenLastCalledWith(expect.stringContaining("may still be going"))
  mockDelete.mockRejectedValueOnce(new Error("offline"))
  await expect(actions().deleteRuns("wf")).resolves.toBe(false)
  expect(toast.error).toHaveBeenLastCalledWith(expect.stringContaining("may still be there"))
  expect(toast.success).not.toHaveBeenCalled()
})

it("shows the code when the host waits for someone to allow it", async () => {
  mockAuthority = "host"
  mockDelete.mockRejectedValueOnce(new HostConsentRequiredError("wait", "4821"))
  await expect(actions().deleteRuns("wf")).resolves.toBe(false)
  expect(toast.warning).toHaveBeenLastCalledWith(expect.stringContaining("4821"))
  mockCancel.mockRejectedValueOnce(new HostConsentRequiredError("wait", null))
  await actions().cancelRun("r1", "why")
  expect(toast.warning).toHaveBeenLastCalledWith(expect.stringContaining("on the host first"))
  expect(toast.error).not.toHaveBeenCalled()
})

it("says what a delete did, and why it did nothing", async () => {
  mockDelete.mockResolvedValueOnce({ deletedCount: 3, skippedActiveCount: 0 })
  await expect(actions().deleteRuns("wf", ["r1"])).resolves.toBe(true)
  expect(mockDelete).toHaveBeenCalledWith("wf", ["r1"])
  expect(toast.success).toHaveBeenLastCalledWith("Run history updated")
  mockDelete.mockResolvedValueOnce({ deletedCount: 3, skippedActiveCount: 1 })
  await expect(actions().deleteRuns("wf")).resolves.toBe(true)
  expect(toast.success).toHaveBeenLastCalledWith(expect.stringContaining("active run(s) kept"))
  mockDelete.mockResolvedValueOnce({ deletedCount: 0, skippedActiveCount: 1 })
  await expect(actions().deleteRuns("wf")).resolves.toBe(false)
  expect(toast.error).toHaveBeenLastCalledWith(expect.stringContaining("Cancel or wait"))
  mockDelete.mockRejectedValueOnce(new Error("disk full"))
  await expect(actions().deleteRuns("wf")).resolves.toBe(false)
  expect(toast.error).toHaveBeenLastCalledWith("Couldn’t delete runs")
})
