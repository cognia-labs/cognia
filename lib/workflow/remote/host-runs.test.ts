let mockAuthority: "local" | "host" = "local"
jest.mock("./write-authority", () => ({ workflowWriteAuthority: () => mockAuthority }))
const mockCall = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => mockCall(...args) },
}))
jest.mock("@/lib/tauri/interactive-approval", () => ({
  withInteractiveApproval: async (command: string, args: object) => ({
    ...args,
    adminLease: `lease:${command}`,
  }),
}))
const mockCancel = jest.fn()
jest.mock("@/lib/workflow/runtime/cancel-run", () => ({
  cancelWorkflowRun: (...args: unknown[]) => mockCancel(...args),
}))
const mockClear = jest.fn(async (_workflowId: string) => ({
  deletedCount: 2,
  skippedActiveCount: 1,
}))
const mockDelete = jest.fn(async (_workflowId: string, runIds: string[]) => ({
  deletedIds: runIds,
  skippedActiveIds: [],
}))
jest.mock("@/lib/db/workflows", () => ({
  clearTerminalRunsForWorkflow: (workflowId: string) => mockClear(workflowId),
  deleteTerminalWorkflowRuns: (workflowId: string, runIds: string[]) =>
    mockDelete(workflowId, runIds),
}))
const mockPull = jest.fn(async (_options: unknown) => [])
jest.mock("@/lib/sync/companion-sync", () => ({
  runSyncDown: (options: unknown) => mockPull(options),
}))

import { cancelRunWhereItRuns, deleteRunHistory } from "./host-runs"

beforeEach(() => {
  jest.clearAllMocks()
  mockAuthority = "local"
})

describe.each(["local", "host"] as const)("cancelling a run (%s)", (authority) => {
  const answerWith = (answer: unknown) => {
    mockAuthority = authority
    ;(authority === "local" ? mockCancel : mockCall).mockResolvedValueOnce(answer)
  }

  it.each([
    ["aborted", "requested"],
    ["lease-signalled", "requested"],
    ["soft-cancelled", "cancelled"],
    ["noop", "ended"],
  ])("reads %s as %s", async (mode, outcome) => {
    // `cancelled` alone is true for a run that was only told to stop.
    answerWith({ cancelled: mode !== "noop", live: false, mode })
    await expect(cancelRunWhereItRuns("r1", "why")).resolves.toBe(outcome)
    if (authority === "local") {
      expect(mockCancel).toHaveBeenCalledWith("r1", "why")
      expect(mockCall).not.toHaveBeenCalled()
    } else {
      expect(mockCancel).not.toHaveBeenCalled()
      expect(mockCall).toHaveBeenCalledWith("workflow_cancel_run", {
        runId: "r1",
        adminLease: "lease:workflow_cancel_run",
      })
    }
  })
})

it("does not know what came of a cancel the Host did not answer", async () => {
  mockAuthority = "host"
  mockCall.mockResolvedValueOnce(null)
  await expect(cancelRunWhereItRuns("r1", "why")).rejects.toThrow("returned no result")
  mockCall.mockRejectedValueOnce(new Error("offline"))
  await expect(cancelRunWhereItRuns("r1", "why")).rejects.toThrow("offline")
})

it("deletes history here where the runs are here", async () => {
  await expect(deleteRunHistory("wf")).resolves.toEqual({ deletedCount: 2, skippedActiveCount: 1 })
  await expect(deleteRunHistory("wf", ["r1"])).resolves.toEqual({
    deletedCount: 1,
    skippedActiveCount: 0,
  })
  expect(mockDelete).toHaveBeenCalledWith("wf", ["r1"])
  expect(mockCall).not.toHaveBeenCalled()
})

// Only the mirror used to be cleared, and the Host kept every run and its logs.
it("has the Host delete what a paired client mirrors, and never only the mirror", async () => {
  mockAuthority = "host"
  mockCall.mockResolvedValueOnce({ deletedCount: 5, skippedActiveCount: 0 })
  await expect(deleteRunHistory("wf", ["r1"])).resolves.toEqual({
    deletedCount: 5,
    skippedActiveCount: 0,
  })
  expect(mockCall).toHaveBeenCalledWith("workflow_run_delete", {
    workflowId: "wf",
    runIds: ["r1"],
    adminLease: "lease:workflow_run_delete",
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(mockPull).toHaveBeenCalledWith({ only: ["workflowRuns"] })

  mockCall.mockRejectedValueOnce(new Error("offline"))
  await expect(deleteRunHistory("wf")).rejects.toThrow("offline")
  mockCall.mockResolvedValueOnce(null)
  await expect(deleteRunHistory("wf")).rejects.toThrow("returned no result")
  expect(mockClear).not.toHaveBeenCalled()
  expect(mockDelete).not.toHaveBeenCalled()
})
