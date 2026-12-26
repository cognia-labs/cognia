import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const mockRead = jest.fn()
const mockChange = jest.fn()
jest.mock("@/lib/plugin/discovery/client", () => ({
  ...jest.requireActual("@/lib/plugin/discovery/client"),
  readDiscovery: (...args: unknown[]) => mockRead(...args),
  changeDiscovery: (...args: unknown[]) => mockChange(...args),
}))
const mockToast = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToast.success(...args),
    error: (...args: unknown[]) => mockToast.error(...args),
  },
}))

import { DiscoveryRequestError } from "@/lib/plugin/discovery/client"
import type { DiscoverySource } from "@/lib/plugin/discovery/protocol"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"

import { httpSource, programRecords, programSource } from "./fixtures"
import { RecordActionDialog } from "./record-action-dialog"

const preview = {
  token: "t1",
  pluginName: "Orca",
  sourceLabel: "Orca",
  actionLabel: "Archive",
  risk: "destructive",
  recordName: "payments-retry",
  recordPath: "/work/payments-retry",
}
const onClose = jest.fn()
const show = (source: DiscoverySource = programSource) => {
  const [action] = programSource.actions
  return render(
    <RecordActionDialog
      host="h"
      hostName="Studio"
      origin={{ source, read: source.reads[0], record: programRecords[0], actions: [action] }}
      action={action}
      onClose={onClose}
    />
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  mockRead.mockReset().mockResolvedValue(preview)
  mockChange.mockReset().mockResolvedValue({})
})

it("asks with the words of the Host, and runs only its token", async () => {
  show()
  expect(await screen.findByText("Archive?")).toBeInTheDocument()
  expect(mockRead).toHaveBeenCalledWith("h", {
    op: "action_preview",
    pluginId: "demo.orca",
    endpointId: "orca-1",
    sourceId: "found",
    readId: "all",
    actionId: "archive",
    recordId: "w1",
    locale: "en",
  })
  expect(screen.getByText("/work/payments-retry")).toBeInTheDocument()
  expect(screen.getByText("Deletes or overwrites something")).toBeInTheDocument()
  expect(screen.getByText(/Cognia cannot check what a program does/)).toBeInTheDocument()
  // The safe answer is the one that Enter gives.
  await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus())
  expect(mockChange).not.toHaveBeenCalled()
  await userEvent.click(screen.getByRole("button", { name: "Continue" }))
  expect(mockChange).toHaveBeenCalledWith("h", { op: "action_run", token: "t1" })
  await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
  expect(mockToast.success).toHaveBeenCalledWith("Archive: done.")
})

it("does nothing when the person says no", async () => {
  show(httpSource)
  await screen.findByText("Archive?")
  expect(screen.queryByText(/Cognia cannot check/)).not.toBeInTheDocument()
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }))
  expect(onClose).toHaveBeenCalledWith(false)
  expect(mockChange).not.toHaveBeenCalled()
})

it("runs an action that only reads without a question", async () => {
  mockRead.mockResolvedValue({ ...preview, risk: "read" })
  mockChange.mockResolvedValue({ message: "3 checked" })
  show()
  await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
  expect(mockToast.success).toHaveBeenCalledWith("3 checked")
  expect(screen.queryByTestId("record-action")).not.toBeInTheDocument()
})

it("shows the approval that another Host waits for, also for a read", async () => {
  mockRead.mockResolvedValue({ ...preview, risk: "read" })
  mockChange.mockRejectedValueOnce(new HostConsentRequiredError("wait", "K7Q2"))
  show()
  expect(await screen.findByText("K7Q2")).toBeInTheDocument()
  await act(async () => screen.getByRole("button", { name: "I approved it, continue" }).click())
  await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
})

it("says when the thing is gone, and reads again when the tool may have changed it", async () => {
  mockRead.mockRejectedValueOnce(new DiscoveryRequestError("gone"))
  const { unmount } = show()
  await waitFor(() => expect(onClose).toHaveBeenCalledWith(false))
  expect(mockToast.error).toHaveBeenCalledWith("It is no longer there. Read the source again.")
  unmount()
  mockChange.mockRejectedValueOnce(new DiscoveryRequestError("failed"))
  show()
  await userEvent.click(await screen.findByRole("button", { name: "Continue" }))
  await waitFor(() => expect(onClose).toHaveBeenLastCalledWith(true))
  expect(mockToast.error).toHaveBeenLastCalledWith(
    "Archive did not work. The log of Studio has the reason."
  )
})

it("does not say that nothing happened when the Host did not answer", async () => {
  mockChange.mockRejectedValueOnce(new Error("offline"))
  show()
  await userEvent.click(await screen.findByRole("button", { name: "Continue" }))
  await waitFor(() => expect(onClose).toHaveBeenLastCalledWith(true))
  expect(mockToast.error).toHaveBeenLastCalledWith(
    "Studio did not answer. Check whether this was done before you try again: Archive."
  )
})
