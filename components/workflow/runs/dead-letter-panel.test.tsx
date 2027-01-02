/**
 * @jest-environment jsdom
 */
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import enMessages from "@/i18n/messages/en.json"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

function makeRow(patch: Partial<WorkflowRunRow> = {}): WorkflowRunRow {
  return {
    id: "run_1",
    workflowId: "wf",
    status: "failed",
    triggerKind: "trigger.manual",
    triggerPayload: { a: 1 },
    startedAt: 1,
    error: { message: "boom", nodeId: "n_fail" },
    lastCompletedStepId: "n_ok",
    executionBinding: {
      versionId: "version_1",
      deploymentId: "deployment_1",
      deploymentRevision: 1,
      entrypoint: "http",
      caller: "client:test",
    },
    replayedByRunIds: ["replay_0", "replay_00"],
    workflowSnapshot: {
      id: "wf",
      schemaVersion: 2,
      name: "wf",
      createdAt: 0,
      updatedAt: 0,
      nodes: [],
      edges: [],
      settings: {} as never,
    } as never,
    ...patch,
  }
}

let currentRows: WorkflowRunRow[] = [makeRow()]
/** What the panel's query answers, taken from `currentRows` when it runs. */
let currentPage: unknown

jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (query: () => unknown) => {
    query()
    return currentPage
  },
}))

const acknowledgeRun = jest.fn(async (..._a: unknown[]) => undefined)
jest.mock("@/lib/db/workflows", () => ({
  listDeadLetters: (workflowId: string, limit: number) => {
    expect(workflowId).toBe("wf")
    currentPage = { rows: currentRows.slice(0, limit), total: currentRows.length }
  },
  acknowledgeRun: (...a: unknown[]) => acknowledgeRun(...a),
}))

const retryWorkflowRun = jest.fn(async (input: { mode: string }) => ({
  runId: input.mode === "failed-step" ? "resume_1" : "replay_1",
  result: { status: "succeeded" as const },
}))
jest.mock("@/lib/workflow/runtime/execution-authority", () => ({
  retryWorkflowRun: (...a: [{ mode: string }]) => retryWorkflowRun(...a),
}))
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), loading: jest.fn(() => "t") },
}))
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }))

jest.mock("@/lib/workflow/remote/write-authority", () => ({
  __esModule: true,
  ...jest.requireActual("@/lib/workflow/remote/write-authority"),
}))

import * as writeAuthority from "@/lib/workflow/remote/write-authority"
import { SeedHistoryIncompleteError } from "@/lib/workflow/runtime/seed-history"
import { DeadLetterPanel } from "./dead-letter-panel"

function wrap() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <DeadLetterPanel workflowId="wf" />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  currentRows = [makeRow()]
})

describe("DeadLetterPanel", () => {
  it("lists failed runs with their error, step and replay badge", () => {
    wrap()
    expect(screen.getByTestId("dead-letter-panel")).toBeInTheDocument()
    expect(screen.getByText("boom")).toBeInTheDocument()
    expect(screen.getByText(/n_fail/)).toBeInTheDocument()
    // The badge opens the latest retry.
    expect(screen.getByRole("link", { name: "retried ×2" })).toHaveAttribute(
      "href",
      "/workflows/run?id=wf&runId=replay_00"
    )
  })

  it("shows ten failed runs of a longer list, then ten more", () => {
    currentRows = Array.from({ length: 25 }, (_, i) => makeRow({ id: `run_${i}` }))
    wrap()
    expect(screen.getByText("Failed runs (25)")).toBeInTheDocument()
    expect(screen.getAllByTestId(/^dead-letter-row-/)).toHaveLength(10)
    fireEvent.click(screen.getByRole("button", { name: "Show more (15)" }))
    expect(screen.getAllByTestId(/^dead-letter-row-/)).toHaveLength(20)
    fireEvent.click(screen.getByTestId("dead-letter-show-more"))
    expect(screen.getAllByTestId(/^dead-letter-row-/)).toHaveLength(25)
    expect(screen.queryByTestId("dead-letter-show-more")).not.toBeInTheDocument()
  })

  it("renders nothing without a failed run", () => {
    currentRows = []
    wrap()
    expect(screen.queryByTestId("dead-letter-panel")).not.toBeInTheDocument()
  })

  it("resume re-runs from the failed step", async () => {
    wrap()
    fireEvent.click(screen.getByTestId("dead-letter-resume-run_1"))
    await waitFor(() => expect(retryWorkflowRun).toHaveBeenCalledTimes(1))
    expect(retryWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run_1",
        mode: "failed-step",
        startStepId: "n_fail",
      })
    )
  })

  it("replay starts a fresh run", async () => {
    wrap()
    fireEvent.click(screen.getByTestId("dead-letter-replay-run_1"))
    await waitFor(() => expect(retryWorkflowRun).toHaveBeenCalledTimes(1))
    expect(retryWorkflowRun).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run_1", mode: "original-version" })
    )
  })

  it("does not offer to run a copy of the paired computer's run here", () => {
    const paired = jest.spyOn(writeAuthority, "workflowWriteAuthority").mockReturnValue("host")
    wrap()
    for (const action of ["resume", "replay"]) {
      const button = screen.getByTestId(`dead-letter-${action}-run_1`)
      expect(button).toBeDisabled()
      expect(button).toHaveAttribute("title", "Re-run this from the desktop that ran it.")
    }
    expect(screen.getByTestId("dead-letter-dismiss-run_1")).toBeEnabled()
    paired.mockRestore()
  })

  it("dismiss acknowledges the run", async () => {
    wrap()
    fireEvent.click(screen.getByTestId("dead-letter-dismiss-run_1"))
    await waitFor(() => expect(acknowledgeRun).toHaveBeenCalledWith("run_1"))
  })

  it("offers only a replay when the run did not fail at a step", () => {
    // The last completed step is no place to continue from: it would run again.
    currentRows = [makeRow({ error: { message: "boom" }, lastCompletedStepId: "n_ok" })]
    wrap()
    expect(screen.queryByTestId("dead-letter-resume-run_1")).toBeNull()
    expect(screen.getByTestId("dead-letter-replay-run_1")).toBeEnabled()
  })

  it("says which results are gone and offers to run it all again", async () => {
    const { toast } = jest.requireMock("sonner") as { toast: { error: jest.Mock } }
    retryWorkflowRun.mockRejectedValueOnce(new SeedHistoryIncompleteError("run_1", ["Fetch"]))
    wrap()
    fireEvent.click(screen.getByTestId("dead-letter-resume-run_1"))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    const [message, options] = toast.error.mock.calls[0]
    expect(message).toContain("Fetch")
    // Nothing is repeated until the person says so.
    expect(retryWorkflowRun).toHaveBeenCalledTimes(1)
    await act(async () => options.action.onClick())
    expect(retryWorkflowRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ runId: "run_1", mode: "original-version" })
    )
  })

  it("renders a minimal failed run with no error object or replay history", () => {
    currentRows = [
      makeRow({ error: undefined, lastCompletedStepId: undefined, replayedByRunIds: undefined }),
    ]
    wrap()
    // Falls back to the generic "Run failed" label and shows no replay badge.
    expect(screen.getByText("Run failed")).toBeInTheDocument()
    expect(screen.queryByText(/retried ×/)).toBeNull()
  })

  it("surfaces a resume failure as an error toast", async () => {
    const { toast } = jest.requireMock("sonner") as { toast: { error: jest.Mock } }
    retryWorkflowRun.mockRejectedValueOnce(new Error("nope"))
    wrap()
    fireEvent.click(screen.getByTestId("dead-letter-resume-run_1"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("nope", { id: "t" }))
  })

  it("surfaces a replay failure as an error toast", async () => {
    const { toast } = jest.requireMock("sonner") as { toast: { error: jest.Mock } }
    retryWorkflowRun.mockRejectedValueOnce(new Error("kaboom"))
    wrap()
    fireEvent.click(screen.getByTestId("dead-letter-replay-run_1"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("kaboom", { id: "t" }))
  })

  it("stringifies a non-Error rejection from resume", async () => {
    const { toast } = jest.requireMock("sonner") as { toast: { error: jest.Mock } }
    retryWorkflowRun.mockRejectedValueOnce("plain string")
    wrap()
    fireEvent.click(screen.getByTestId("dead-letter-resume-run_1"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("plain string", { id: "t" }))
  })

  it("stringifies a non-Error rejection from replay", async () => {
    const { toast } = jest.requireMock("sonner") as { toast: { error: jest.Mock } }
    retryWorkflowRun.mockRejectedValueOnce(123)
    wrap()
    fireEvent.click(screen.getByTestId("dead-letter-replay-run_1"))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("123", { id: "t" }))
  })

  it("renders nothing when the queue is empty", () => {
    currentRows = []
    wrap()
    expect(screen.queryByTestId("dead-letter-panel")).toBeNull()
  })
})
