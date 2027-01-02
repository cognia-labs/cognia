/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

import enMessages from "@/i18n/messages/en.json"
import { RunLeftWorkOpenError } from "@/lib/workflow/runtime/run-stop"
import { StepInLoopError } from "@/lib/workflow/runtime/step-scope"
import type { RunStatus } from "@cognia/plugin-contract/types/workflow/visual"

type Retry = {
  runId: string
  mode: string
  startStepId?: string
  afterCheck?: boolean
  onAdmitted: (runId: string) => void
}
type Outcome = { runId: string; result: { status: RunStatus; error?: { message: string } } }
const mockRetry = jest.fn<Promise<Outcome>, [Retry]>()
jest.mock("@/lib/workflow/runtime/execution-authority", () => ({
  retryWorkflowRun: (input: Retry) => mockRetry(input),
}))
const mockPush = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }))
jest.mock("sonner", () => ({
  toast: {
    loading: jest.fn(() => "toast_1"),
    success: jest.fn(),
    info: jest.fn(),
    message: jest.fn(),
    error: jest.fn(),
  },
}))

import { useRetryRun } from "./use-retry-run"

const { toast } = jest.requireMock("sonner") as { toast: Record<string, jest.Mock> }
const RUN = {
  id: "run_1",
  workflowId: "wf",
  executionBinding: {
    versionId: "version_1",
    deploymentId: "deployment_1",
    deploymentRevision: 1,
    entrypoint: "desktop" as const,
    caller: "ui",
  },
}

beforeEach(() => {
  jest.clearAllMocks()
  mockRetry.mockImplementation(async ({ onAdmitted }) => {
    onAdmitted("run_2")
    return { runId: "run_2", result: { status: "succeeded" } }
  })
})

const setup = () => renderHook(() => useRetryRun("panel")).result

it.each([
  ["succeeded", "success", "completed"],
  ["waiting", "info", "waitingForHuman"],
  ["pending", "info", "runQueued"],
  ["cancelled", "message", "runCancelled"],
  ["failed", "error", "runFailed"],
] as const)("reports a retry that is %s as that, with a way to it", async (status, tone, key) => {
  mockRetry.mockResolvedValueOnce({
    runId: "run_2",
    result: { status, ...(status === "failed" ? { error: { message: "boom" } } : {}) },
  })
  const result = setup()
  await act(() => result.current.retry(RUN, { mode: "original-version" }))
  const [message, options] = toast[tone].mock.calls[0] as [
    string,
    { id: string; action: { onClick: () => void } },
  ]
  const text = enMessages.workflows.canvasToast[key]
  expect(message).toBe(status === "failed" ? `${text}: boom` : text)
  expect(options.id).toBe("toast_1")
  options.action.onClick()
  expect(mockPush).toHaveBeenCalledWith("/workflows/run?id=wf&runId=run_2")
  expect(result.current.busyRunId).toBeNull()
})

it("offers the new run while it is still going, and takes one retry at a time", async () => {
  let finish: (outcome: Outcome) => void = () => {}
  mockRetry.mockImplementationOnce(({ onAdmitted }) => {
    onAdmitted("run_2")
    return new Promise((resolve) => (finish = resolve))
  })
  const onAdmitted = jest.fn()
  const result = setup()
  act(() => {
    void result.current.retry(RUN, { mode: "failed-step", startStepId: "n_1", onAdmitted })
    void result.current.retry({ ...RUN, id: "run_other" }, { mode: "original-version" })
  })
  expect(mockRetry).toHaveBeenCalledTimes(1)
  expect(mockRetry).toHaveBeenCalledWith(
    expect.objectContaining({ runId: "run_1", startStepId: "n_1", operatedBy: "panel" })
  )
  expect(onAdmitted).toHaveBeenCalledWith("run_2")
  expect(result.current.busyRunId).toBe("run_1")
  expect(toast.loading).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({ id: "toast_1", action: expect.any(Object) })
  )
  await act(async () => finish({ runId: "run_2", result: { status: "succeeded" } }))
  expect(result.current.busyRunId).toBeNull()
})

it("offers to run it all when it cannot continue from the step", async () => {
  mockRetry.mockRejectedValueOnce(new StepInLoopError("n_1", "n_loop"))
  const result = setup()
  await act(() => result.current.retry(RUN, { mode: "failed-step", startStepId: "n_1" }))
  const [message, options] = toast.error.mock.calls[0] as [
    string,
    { action: { onClick: () => void } },
  ]
  expect(message).toBe(enMessages.workflows.runs.startRefused.stepInLoop)
  expect(mockRetry).toHaveBeenCalledTimes(1)
  await act(async () => options.action.onClick())
  expect(mockRetry).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "original-version" }))
})

// The step may have done its work: only the person can say it may be done again.
it("runs a step that may have done its work again only after a look at it", async () => {
  mockRetry.mockRejectedValueOnce(new RunLeftWorkOpenError("run_1", "Charge"))
  const result = setup()
  await act(() => result.current.retry(RUN, { mode: "failed-step", startStepId: "n_1" }))
  const [message, options] = toast.error.mock.calls[0] as [
    string,
    { action: { label: string; onClick: () => void } },
  ]
  expect(message).toContain("Charge")
  expect(options.action.label).toBe(enMessages.workflows.runs.startRefused.runAgainAnyway)
  expect(mockRetry).toHaveBeenCalledTimes(1)
  expect(mockRetry.mock.calls[0][0].afterCheck).toBeUndefined()
  await act(async () => options.action.onClick())
  expect(mockRetry).toHaveBeenLastCalledWith(
    expect.objectContaining({ mode: "failed-step", startStepId: "n_1", afterCheck: true })
  )
})

it("says why a run cannot be run again instead of trying", async () => {
  const result = setup()
  const draft = { ...RUN, executionBinding: undefined }
  expect(result.current.unavailable(RUN)).toBeUndefined()
  const reason = enMessages.workflows.runs.detail.formalRetryUnavailable
  expect(result.current.unavailable(draft)).toBe(reason)
  await act(() => result.current.retry(draft, { mode: "original-version" }))
  expect(mockRetry).not.toHaveBeenCalled()
  expect(toast.error).toHaveBeenCalledWith(reason)
})

it("says what else went wrong", async () => {
  mockRetry.mockRejectedValueOnce("offline")
  const result = setup()
  await act(() => result.current.retry(RUN, { mode: "original-version" }))
  expect(toast.error).toHaveBeenCalledWith("offline", { id: "toast_1" })
})
