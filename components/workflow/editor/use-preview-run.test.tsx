/**
 * @jest-environment jsdom
 */
import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"

import { createEditorStore } from "@/lib/workflow/editor/store"
import type { EditorPreviewOutcome } from "@/lib/workflow/remote/editor-preview-run"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

const startEditorPreviewRun = jest.fn<Promise<EditorPreviewOutcome>, unknown[]>()
jest.mock("@/lib/workflow/remote/editor-preview-run", () => ({
  startEditorPreviewRun: (...a: unknown[]) => startEditorPreviewRun(...a),
}))

const persistEditorWorkflow = jest.fn()
jest.mock("@/lib/workflow/editor/persist-workflow", () => ({
  persistEditorWorkflow: (...a: unknown[]) => persistEditorWorkflow(...a),
}))

const toast = { success: jest.fn(), error: jest.fn(), warning: jest.fn(), message: jest.fn() }
jest.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => toast.success(...a),
    error: (...a: unknown[]) => toast.error(...a),
    warning: (...a: unknown[]) => toast.warning(...a),
    message: (...a: unknown[]) => toast.message(...a),
  },
}))
jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string, vars?: Record<string, unknown>) =>
    vars ? `${ns}.${key}:${JSON.stringify(vars)}` : `${ns}.${key}`,
}))

import { usePreviewRun } from "./use-preview-run"

function buildWorkflow(): VisualWorkflow {
  return {
    id: "wf_phone",
    schemaVersion: 2,
    name: "Phone",
    createdAt: 1,
    updatedAt: 1,
    nodes: [
      {
        id: "n_start",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Start", params: {} },
      },
    ],
    edges: [],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
  }
}

const started: EditorPreviewOutcome = {
  status: "started",
  workflowId: "wf_phone",
  runId: "run_1",
  where: "host",
  warningCount: 0,
  editedSinceSave: false,
}

const askInputs = jest.fn(async () => ({}))
const onStarted = jest.fn()
const deps = expect.objectContaining({ askInputs, confirmUpstream: expect.any(Function) })

beforeEach(() => {
  startEditorPreviewRun.mockReset()
  onStarted.mockReset()
  for (const fn of Object.values(toast)) fn.mockReset()
})

describe("usePreviewRun", () => {
  it("hands the shell the run a full preview started", async () => {
    startEditorPreviewRun.mockResolvedValue(started)
    const store = createEditorStore(buildWorkflow())
    const { result } = renderHook(() => usePreviewRun(store, { askInputs, onStarted }))

    await act(() => result.current.run({ mode: "full" }))

    expect(startEditorPreviewRun).toHaveBeenCalledWith(store, { mode: "full" }, deps)
    expect(onStarted).toHaveBeenCalledWith(started)
    expect(result.current.running).toBe(false)
  })

  it("consumes the editor's run-from-here and run-only-this-node requests", async () => {
    startEditorPreviewRun.mockResolvedValue(started)
    const store = createEditorStore(buildWorkflow())
    renderHook(() => usePreviewRun(store, { askInputs, onStarted }))

    act(() => store.getState().requestRunFromStep("n_start"))
    await waitFor(() =>
      expect(startEditorPreviewRun).toHaveBeenCalledWith(
        store,
        { mode: "from-step", stepId: "n_start" },
        deps
      )
    )
    expect(store.getState().requestedRunFromStepId).toBeNull()

    await waitFor(() => expect(onStarted).toHaveBeenCalledTimes(1))
    act(() => store.getState().requestRunSingleStep("n_start"))
    await waitFor(() =>
      expect(startEditorPreviewRun).toHaveBeenCalledWith(
        store,
        { mode: "single-step", stepId: "n_start" },
        deps
      )
    )
    expect(store.getState().requestedRunSingleStepId).toBeNull()
  })

  it("says when the run does not have the latest edits, or the Host has another version", async () => {
    const store = createEditorStore(buildWorkflow())
    const { result } = renderHook(() => usePreviewRun(store, { askInputs, onStarted }))
    startEditorPreviewRun.mockResolvedValueOnce({ ...started, editedSinceSave: true })
    await act(() => result.current.run({ mode: "full" }))
    expect(toast.message).toHaveBeenCalledWith("workflows.previewRun.editedSinceSave")
    expect(onStarted).toHaveBeenCalledTimes(1)

    startEditorPreviewRun.mockResolvedValueOnce({
      status: "refused",
      reason: "draft_changed",
      detail: "not the definition the caller has",
    })
    await act(() => result.current.run({ mode: "full" }))
    expect(toast.error).toHaveBeenCalledWith("workflows.previewRun.changedOnHost")
    expect(onStarted).toHaveBeenCalledTimes(1)
  })

  it("says nothing when the start input form was closed", async () => {
    startEditorPreviewRun.mockResolvedValue({ status: "cancelled" })
    const store = createEditorStore(buildWorkflow())
    const { result } = renderHook(() => usePreviewRun(store, { askInputs, onStarted }))
    await act(() => result.current.run({ mode: "full" }))
    expect(result.current.running).toBe(false)
    expect(onStarted).not.toHaveBeenCalled()
    for (const fn of Object.values(toast)) expect(fn).not.toHaveBeenCalled()
  })

  it("does not start a second run while one is starting", async () => {
    let finish: (outcome: EditorPreviewOutcome) => void = () => {}
    startEditorPreviewRun.mockImplementation(
      () => new Promise<EditorPreviewOutcome>((resolve) => (finish = resolve))
    )
    const store = createEditorStore(buildWorkflow())
    const { result } = renderHook(() => usePreviewRun(store, { askInputs, onStarted }))

    let first: Promise<void> = Promise.resolve()
    act(() => {
      first = result.current.run({ mode: "full" })
      void result.current.run({ mode: "full" })
    })
    expect(startEditorPreviewRun).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(result.current.running).toBe(true))
    await act(async () => {
      finish(started)
      await first
    })
    expect(result.current.running).toBe(false)
  })

  it("points at the problems instead of running when diagnostics block it", async () => {
    startEditorPreviewRun.mockResolvedValue({ status: "blocked", errorCount: 2, warningCount: 0 })
    const store = createEditorStore(buildWorkflow())
    const onBlocked = jest.fn()
    const { result } = renderHook(() => usePreviewRun(store, { onBlocked, askInputs, onStarted }))

    await act(() => result.current.run({ mode: "full" }))

    expect(toast.error).toHaveBeenCalledWith("workflows.diagnostics.blockedRunTitle", {
      description: 'workflows.diagnostics.blockedRunSummary:{"count":2}',
    })
    expect(store.getState().requestedProblemsPanel).toBe(true)
    expect(onBlocked).toHaveBeenCalledTimes(1)
    expect(onStarted).not.toHaveBeenCalled()
  })

  it.each([
    [{ status: "host-pending" } as const, "message", "workflows.previewRun.hostPending"],
    [
      { status: "refused", reason: "host_write_refused", detail: "not found" } as const,
      "error",
      'workflows.previewRun.saveRefused:{"detail":"not found"}',
    ],
    [
      { status: "refused", reason: "step_not_found", detail: "Step n_x" } as const,
      "error",
      'workflows.previewRun.refused:{"detail":"Step n_x"}',
    ],
  ])("says why nothing ran (%o)", async (outcome, channel, text) => {
    startEditorPreviewRun.mockResolvedValue(outcome)
    const store = createEditorStore(buildWorkflow())
    const { result } = renderHook(() => usePreviewRun(store, { askInputs, onStarted }))

    await act(() => result.current.run({ mode: "full" }))

    expect(toast[channel as keyof typeof toast]).toHaveBeenCalledWith(text)
    expect(onStarted).not.toHaveBeenCalled()
  })

  it("warns about non-blocking diagnostics and reports a failure to start", async () => {
    startEditorPreviewRun.mockResolvedValueOnce({ ...started, warningCount: 3 })
    const store = createEditorStore(buildWorkflow())
    const { result } = renderHook(() => usePreviewRun(store, { askInputs, onStarted }))
    await act(() => result.current.run({ mode: "full" }))
    expect(toast.warning).toHaveBeenCalledWith('workflows.diagnostics.runWithWarnings:{"count":3}')

    startEditorPreviewRun.mockRejectedValueOnce(new Error("offline"))
    await act(() => result.current.run({ mode: "full" }))
    expect(toast.error).toHaveBeenCalledWith('workflows.previewRun.failed:{"message":"offline"}')
    expect(result.current.running).toBe(false)
  })

  it("counts as running until the shell is done with the run", async () => {
    startEditorPreviewRun.mockResolvedValue({ ...started, where: "local" })
    let end = () => {}
    onStarted.mockImplementation(() => new Promise<void>((resolve) => (end = resolve)))
    const store = createEditorStore(buildWorkflow())
    const { result } = renderHook(() => usePreviewRun(store, { askInputs, onStarted }))
    let first: Promise<void> = Promise.resolve()
    act(() => {
      first = result.current.run({ mode: "full" })
    })
    await waitFor(() => expect(onStarted).toHaveBeenCalled())
    expect(result.current.running).toBe(true)
    await act(async () => {
      end()
      await first
    })
    expect(result.current.running).toBe(false)
  })

  it("says so when the save before the run could not register its triggers", async () => {
    startEditorPreviewRun.mockImplementation(async (store, _request, overrides) => {
      await (overrides as { persist: (s: unknown) => Promise<unknown> }).persist(store)
      return started
    })
    persistEditorWorkflow.mockResolvedValue({ triggerRegistration: { ok: false } })
    const store = createEditorStore(buildWorkflow())
    const { result } = renderHook(() => usePreviewRun(store, { askInputs, onStarted }))
    await act(() => result.current.run({ mode: "full" }))
    expect(persistEditorWorkflow).toHaveBeenCalledWith(store)
    expect(toast.error).toHaveBeenCalledWith("workflows.canvasToast.triggerRegistrationFailed")
    expect(onStarted).toHaveBeenCalled()
  })
})
