/**
 * @jest-environment jsdom
 *
 * Run-detail header coverage for the token/cost usage pill (aggregated from
 * step_usage events). The timeline/step-inspector internals have their own
 * suites; this exercises the live-query join + header rendering.
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { toast } from "sonner"
import enMessages from "@/i18n/messages/en.json"
import { getDb } from "@/lib/db/schema"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { SeedHistoryIncompleteError } from "@/lib/workflow/runtime/seed-history"
import { RunDetail } from "./run-detail"

jest.mock("./run-graph", () => ({ RunGraph: () => <div aria-label="Workflow map" /> }))
// The interactive page is a2ui's, reached through the `interactive-page` port.
let mockInteractivePage: unknown = null
jest.mock("@/hooks/modules/use-port", () => ({
  usePort: (id: string) => (id === "interactive-page" ? mockInteractivePage : undefined),
}))

const routerPush = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush }),
}))

type RetryInput = { onAdmitted?: (runId: string) => void }
const retryWorkflowRunMock = jest.fn(async (input: RetryInput) => {
  input.onAdmitted?.("run2")
  return { runId: "run2", result: { runId: "run2", status: "succeeded" as const } }
})
jest.mock("@/lib/workflow/runtime/execution-authority", () => ({
  __esModule: true,
  retryWorkflowRun: (input: RetryInput) => retryWorkflowRunMock(input),
}))

// The phone in the paired cases: the Host owns the run, and the step events
// are read from it (`workflow_run_events_list`).
let mockAuthority: "local" | "host" = "local"
jest.mock("@/lib/workflow/remote/write-authority", () => ({
  workflowWriteAuthority: () => mockAuthority,
}))
const hostCall = jest.fn(async (..._args: unknown[]): Promise<unknown> => null)
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => hostCall(...args) },
}))

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  mockAuthority = "local"
  hostCall.mockReset()
  await restoreDb()
  retryWorkflowRunMock.mockClear()
  routerPush.mockClear()
  mockInteractivePage = null
})

const snapshot: VisualWorkflow = {
  id: "wf1",
  schemaVersion: 2,
  name: "Usage workflow",
  createdAt: 0,
  updatedAt: 0,
  nodes: [
    {
      id: "n1",
      type: "ai.prompt",
      typeVersion: 2,
      position: { x: 0, y: 0 },
      data: { label: "Ask", params: { userPrompt: "hi" } },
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

const nameOf = (id: string) => snapshot.nodes.find((node) => node.id === id)!.data.label

function wrap() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <RunDetail workflowId="wf1" runId="run1" />
    </NextIntlClientProvider>
  )
}

describe("RunDetail", () => {
  // `get` of a missing row resolves `undefined`, which is also what the live
  // query reports while loading: an unknown run used to stay on the skeleton.
  it("says a run that does not exist was not found", async () => {
    wrap()
    expect(await screen.findByTestId("run-detail-not-found")).toBeInTheDocument()
  })

  it("marks the finished run as seen", async () => {
    await getDb().workflowRuns.put({
      id: "run1",
      workflowId: "wf1",
      status: "succeeded",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      startedAt: 100,
      completedAt: 200,
      workflowSnapshot: snapshot,
    })
    wrap()
    await waitFor(async () =>
      expect(await getDb().runAcknowledgements.get("workflow:run1")).toBeDefined()
    )
  })

  it("reads a paired Host's step events, and keeps its re-runs to that Host", async () => {
    mockAuthority = "host"
    const run = {
      id: "run1",
      workflowId: "wf1",
      status: "succeeded",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      startedAt: 100,
      completedAt: 200,
      workflowSnapshot: snapshot,
      executionBinding: {
        versionId: "version_1",
        deploymentId: "deployment_1",
        deploymentRevision: 1,
        entrypoint: "desktop",
        caller: "ui",
      },
    }
    hostCall.mockResolvedValue({
      run,
      events: [
        {
          id: "e1",
          runId: "run1",
          sequence: 1,
          ts: 110,
          type: "step_started",
          stepId: "n1",
        },
        {
          id: "e2",
          runId: "run1",
          sequence: 2,
          ts: 150,
          type: "step_completed",
          stepId: "n1",
          payload: { output: "ok" },
        },
      ],
      nextSequence: 2,
      terminal: true,
    })

    wrap()

    // Nothing of this run is in the phone's own tables: the Host's row opens it.
    expect(await screen.findByText("Usage workflow")).toBeInTheDocument()
    expect(hostCall).toHaveBeenCalledWith("workflow_run_events_list", {
      runId: "run1",
      afterSequence: 0,
      limit: 200,
    })
    for (const id of [
      "run-detail-rerun-original",
      "run-detail-rerun-current",
      "run-detail-rerun-from-step",
    ]) {
      expect(screen.getByTestId(id)).toBeDisabled()
    }
    fireEvent.click(screen.getByTestId("run-detail-rerun-original"))
    expect(retryWorkflowRunMock).not.toHaveBeenCalled()
  })

  it("says a run the paired Host does not have was not found", async () => {
    mockAuthority = "host"
    hostCall.mockResolvedValue({ run: null, events: [], nextSequence: 0, terminal: true })
    wrap()
    expect(await screen.findByTestId("run-detail-not-found")).toBeInTheDocument()
  })

  it("shows the aggregated token + cost pill when steps reported usage", async () => {
    await getDb().workflowRuns.put({
      id: "run1",
      workflowId: "wf1",
      status: "succeeded",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      startedAt: 100,
      completedAt: 200,
      workflowSnapshot: snapshot,
      versionId: "version_1",
      deploymentId: "deployment_1",
      deploymentRevision: 1,
      executionBinding: {
        versionId: "version_1",
        deploymentId: "deployment_1",
        deploymentRevision: 1,
        entrypoint: "http",
        caller: "client:test",
      },
    })
    await getDb().workflowRunEvents.bulkPut([
      { id: "e1", runId: "run1", sequence: 101, ts: 101, type: "step_started", stepId: "n1" },
      {
        id: "e2",
        runId: "run1",
        sequence: 110,
        ts: 110,
        type: "step_usage",
        stepId: "n1",
        payload: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500, costUsd: 0.02 },
      },
      {
        id: "e3",
        runId: "run1",
        sequence: 120,
        ts: 120,
        type: "step_completed",
        stepId: "n1",
        payload: { output: { completion: "x" } },
      },
    ])

    wrap()
    await waitFor(() => expect(screen.getByTestId("run-usage-pill")).toBeInTheDocument())
    expect(screen.getByTestId("run-usage-pill").textContent).toContain("1.5K tok")
    expect(screen.getByTestId("run-usage-pill").textContent).toContain("$0.020 est.")
  })

  it("shows the run budget under the header when the workflow set one", async () => {
    await getDb().workflowRuns.put({
      id: "run1",
      workflowId: "wf1",
      status: "failed",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      startedAt: 100,
      completedAt: 200,
      workflowSnapshot: { ...snapshot, settings: { ...snapshot.settings, maxCostUsd: 0.01 } },
      error: { message: "spent", nodeId: "n1", code: "budget_exhausted" },
    })
    await getDb().workflowRunEvents.bulkPut([
      {
        id: "e1",
        runId: "run1",
        sequence: 110,
        ts: 110,
        type: "step_usage",
        stepId: "n1",
        payload: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500, costUsd: 0.02 },
      },
    ])

    wrap()
    await waitFor(() => expect(screen.getByTestId("run-budget")).toBeInTheDocument())
    expect(screen.getByTestId("run-budget")).toHaveTextContent("Budget: $0.020 of $0.010")
    expect(screen.getByTestId("run-budget-exhausted")).toBeInTheDocument()
  })

  it("omits the pill when no step reported usage", async () => {
    await getDb().workflowRuns.put({
      id: "run1",
      workflowId: "wf1",
      status: "succeeded",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      startedAt: 100,
      completedAt: 200,
      workflowSnapshot: snapshot,
      versionId: "version_1",
      deploymentId: "deployment_1",
      deploymentRevision: 1,
      executionBinding: {
        versionId: "version_1",
        deploymentId: "deployment_1",
        deploymentRevision: 1,
        entrypoint: "http",
        caller: "client:test",
      },
    })
    await getDb().workflowRunEvents.put({
      id: "e1",
      runId: "run1",
      sequence: 120,
      ts: 120,
      type: "step_completed",
      stepId: "n1",
      payload: { output: {} },
    })

    wrap()
    await waitFor(() => expect(screen.getByText("Usage workflow")).toBeInTheDocument())
    expect(screen.queryByTestId("run-usage-pill")).toBeNull()
  })

  it("re-runs from the auto-selected step, seeding the displayed run's outputs", async () => {
    await getDb().workflowRuns.put({
      id: "run1",
      workflowId: "wf1",
      status: "succeeded",
      triggerKind: "trigger.manual",
      triggerPayload: { greeting: "hi" },
      startedAt: 100,
      completedAt: 200,
      workflowSnapshot: snapshot,
      versionId: "version_1",
      deploymentId: "deployment_1",
      deploymentRevision: 1,
      executionBinding: {
        versionId: "version_1",
        deploymentId: "deployment_1",
        deploymentRevision: 1,
        entrypoint: "http",
        caller: "client:test",
      },
    })
    await getDb().workflowRunEvents.put({
      id: "e1",
      runId: "run1",
      sequence: 120,
      ts: 120,
      type: "step_completed",
      stepId: "n1",
      payload: { output: { completion: "x" } },
    })

    wrap()
    const btn = await screen.findByTestId("run-detail-rerun-from-step")
    // Auto-pick selects the last step (n1) so the button is enabled.
    await waitFor(() => expect(btn).not.toBeDisabled())
    fireEvent.click(btn)

    await waitFor(() => expect(retryWorkflowRunMock).toHaveBeenCalledTimes(1))
    const arg = retryWorkflowRunMock.mock.calls[0][0] as unknown as Record<string, unknown>
    expect(arg).toEqual(
      expect.objectContaining({
        runId: "run1",
        mode: "failed-step",
        startStepId: "n1",
      })
    )
    await waitFor(() => expect(routerPush).toHaveBeenCalledWith(expect.stringContaining("run2")))
  })

  it("says why it cannot continue from a step and offers the whole workflow", async () => {
    await seedFinishedRun()
    await getDb().workflowRuns.update("run1", {
      executionBinding: {
        versionId: "version_1",
        deploymentId: "deployment_1",
        deploymentRevision: 1,
        entrypoint: "http",
        caller: "client:test",
      },
    })
    await getDb().workflowRunEvents.put({
      id: "e1",
      runId: "run1",
      sequence: 1,
      ts: 120,
      type: "step_completed",
      stepId: "n1",
      payload: { output: {} },
    })
    const shown = jest.spyOn(toast, "error").mockReturnValue(1)
    retryWorkflowRunMock.mockRejectedValueOnce(new SeedHistoryIncompleteError("run1", ["Fetch"]))
    wrap()
    const btn = await screen.findByTestId("run-detail-rerun-from-step")
    await waitFor(() => expect(btn).not.toBeDisabled())
    fireEvent.click(btn)
    await waitFor(() => expect(shown).toHaveBeenCalled())
    expect(shown.mock.calls[0][0]).toContain("Fetch")
    expect(retryWorkflowRunMock).toHaveBeenCalledTimes(1)
    const { action } = shown.mock.calls[0][1] as unknown as { action: { onClick: () => void } }
    await act(async () => action.onClick())
    await waitFor(() =>
      expect(retryWorkflowRunMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "original-version" })
      )
    )
    shown.mockRestore()
  })

  // The route stays mounted, and "continue from" used to keep the step picked in
  // the run shown before.
  it("continues from a step of the run on screen after moving to another run", async () => {
    await seedFinishedRun()
    const base = (await getDb().workflowRuns.get("run1"))!
    const binding = {
      versionId: "version_1",
      deploymentId: "deployment_1",
      deploymentRevision: 1,
      entrypoint: "http" as const,
      caller: "client:test",
    }
    const failedAt = (id: string, nodeId: string) => ({
      ...base,
      id,
      status: "failed" as const,
      error: { message: "boom", nodeId },
      executionBinding: binding,
    })
    await getDb().workflowRuns.bulkPut([failedAt("run1", "n1"), failedAt("run_two", "n_other")])
    const at = (runId: string) => (
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <RunDetail workflowId="wf1" runId={runId} />
      </NextIntlClientProvider>
    )
    const { rerender } = render(at("run1"))
    const button = await screen.findByTestId("run-detail-rerun-from-step")
    await waitFor(() => expect(button).toHaveTextContent(`Continue from “${nameOf("n1")}”`))

    rerender(at("run_two"))
    await waitFor(() =>
      expect(screen.getByTestId("run-detail-rerun-from-step")).toHaveTextContent(
        "Continue from “n_other”"
      )
    )
    fireEvent.click(screen.getByTestId("run-detail-rerun-from-step"))
    await waitFor(() =>
      expect(retryWorkflowRunMock).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "run_two", startStepId: "n_other" })
      )
    )
  })

  it("goes back to the history of the workflow the run belongs to", async () => {
    await seedFinishedRun()
    render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        {/* The link that led here named the sub-workflow. */}
        <RunDetail workflowId="wf_child" runId="run1" />
      </NextIntlClientProvider>
    )
    expect(await screen.findByRole("link", { name: "Back to runs" })).toHaveAttribute(
      "href",
      "/workflows/runs?id=wf1"
    )
  })

  it("exposes original-version and current-production retries for formal runs", async () => {
    await getDb().workflowRuns.put({
      id: "run1",
      workflowId: "wf1",
      status: "failed",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      startedAt: 100,
      completedAt: 200,
      workflowSnapshot: snapshot,
      versionId: "version_1",
      deploymentId: "deployment_1",
      deploymentRevision: 3,
      executionBinding: {
        versionId: "version_1",
        deploymentId: "deployment_1",
        deploymentRevision: 3,
        entrypoint: "mcp",
        caller: "principal:alice",
      },
      traceId: "trace_1",
      lineage: { rootRunId: "run1" },
    })

    wrap()
    fireEvent.click(await screen.findByTestId("run-detail-rerun-original"))
    await waitFor(() =>
      expect(retryWorkflowRunMock).toHaveBeenCalledWith(
        expect.objectContaining({ runId: "run1", mode: "original-version" })
      )
    )
    expect(screen.getByTestId("run-provenance")).toHaveTextContent("entrypoint mcp")
    expect(screen.getByTestId("run-provenance")).toHaveTextContent("deployment revision 3")
  })

  it("names the environment a run again stays in, and what to check before it", async () => {
    await seedFinishedRun()
    await getDb().workflowRuns.update("run1", {
      status: "failed",
      error: { message: "gone", nodeId: "n1", code: "step_outcome_unknown" },
      executionBinding: {
        environment: "staging",
        versionId: "version_1",
        deploymentId: "deployment_1",
        deploymentRevision: 1,
        entrypoint: "http",
        caller: "client:test",
      },
    })
    wrap()
    expect(await screen.findByTestId("run-detail-rerun-current")).toHaveTextContent(
      "Run current version in staging"
    )
    expect(screen.getByTestId("run-provenance")).toHaveTextContent("staging")
    expect(screen.getByTestId("run-detail-open-work")).toHaveTextContent(
      `Check what “${nameOf("n1")}” did`
    )
  })

  it("renders the export button and the step breakdown table", async () => {
    await getDb().workflowRuns.put({
      id: "run1",
      workflowId: "wf1",
      status: "succeeded",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      startedAt: 100,
      completedAt: 200,
      workflowSnapshot: snapshot,
    })
    await getDb().workflowRunEvents.bulkPut([
      { id: "e1", runId: "run1", sequence: 101, ts: 101, type: "step_started", stepId: "n1" },
      {
        id: "e2",
        runId: "run1",
        sequence: 150,
        ts: 150,
        type: "step_completed",
        stepId: "n1",
        payload: { output: {} },
      },
    ])

    wrap()
    expect(await screen.findByTestId("run-detail-export")).toBeInTheDocument()
    // The breakdown table surfaces the step by its node label ("Ask").
    expect(await screen.findByTestId("breakdown-row-n1")).toHaveTextContent("Ask")
  })

  async function seedFinishedRun() {
    await getDb().workflowRuns.put({
      id: "run1",
      workflowId: "wf1",
      status: "succeeded",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      startedAt: 100,
      completedAt: 200,
      workflowSnapshot: snapshot,
    })
  }

  it("offers the interactive page through the port, with the run as its source", async () => {
    const sources: unknown[] = []
    mockInteractivePage = {
      Dialog: ({ source, trigger }: { source: unknown; trigger: React.ReactNode }) => {
        sources.push(source)
        return <>{trigger}</>
      },
    }
    await seedFinishedRun()
    wrap()
    expect(await screen.findByTestId("run-detail-interactive-page")).toBeInTheDocument()
    expect(sources.at(-1)).toMatchObject({
      kind: "workflow-run",
      run: { id: "run1" },
      workflowName: "Usage workflow",
    })
  })

  it("offers no interactive page when no module provides one", async () => {
    await seedFinishedRun()
    wrap()
    expect(await screen.findByTestId("run-detail-export")).toBeInTheDocument()
    expect(screen.queryByTestId("run-detail-interactive-page")).not.toBeInTheDocument()
  })

  it("shows not-found even with a stale local mirror when the paired Host explicitly returns null (ADV-11)", async () => {
    mockAuthority = "host"
    await seedFinishedRun()
    hostCall.mockResolvedValue({ run: null, events: [], nextSequence: 0, terminal: true })
    wrap()
    expect(await screen.findByTestId("run-detail-not-found")).toBeInTheDocument()
    expect(screen.queryByTestId("run-detail-export")).not.toBeInTheDocument()
  })

  it("flags an offline cached snapshot banner when the paired Host is unreachable (ADV-11)", async () => {
    mockAuthority = "host"
    await seedFinishedRun()
    await getDb().workflowRuns.update("run1", {
      prunedAt: 1_700_000_000_000,
      prunedEventCount: 19,
    })
    hostCall.mockRejectedValue(new Error("desktop offline"))
    wrap()
    const banner = await screen.findByTestId("run-detail-log-banner")
    expect(banner).toHaveTextContent(/cached snapshot/i)
    expect(banner).toHaveTextContent(/19/)
  })

  it("goes to the new run as soon as it exists, not when it has ended (R02-03)", async () => {
    await getDb().workflowRuns.put({
      id: "run1",
      workflowId: "wf1",
      status: "failed",
      triggerKind: "trigger.manual",
      triggerPayload: {},
      startedAt: 100,
      completedAt: 200,
      workflowSnapshot: snapshot,
      versionId: "version_1",
      deploymentId: "deployment_1",
      deploymentRevision: 1,
      executionBinding: {
        versionId: "version_1",
        deploymentId: "deployment_1",
        deploymentRevision: 1,
        entrypoint: "desktop",
        caller: "ui",
      },
    })
    retryWorkflowRunMock.mockImplementationOnce((input) => {
      input.onAdmitted?.("run_waiting_2")
      return new Promise<never>(() => {})
    })

    wrap()
    fireEvent.click(await screen.findByTestId("run-detail-rerun-current"))
    await waitFor(() =>
      expect(routerPush).toHaveBeenCalledWith(expect.stringContaining("run_waiting_2"))
    )
  })

  it("detects local event truncation past 2,000 rows and loads the remaining events on demand (WTA-06)", async () => {
    await seedFinishedRun()
    const rows = Array.from({ length: 2_001 }, (_, idx) => ({
      id: `evt_${idx}`,
      runId: "run1",
      sequence: idx + 1,
      ts: 1_000 + idx,
      type: "run_log" as const,
      level: "info" as const,
      payload: { message: `event ${idx}` },
    }))
    await getDb().workflowRunEvents.bulkPut(rows)

    wrap()
    const banner = await screen.findByTestId("run-detail-log-banner")
    expect(banner).toHaveTextContent(/2000.*2001|2,000.*2,001/)
    const loadMore = screen.getByTestId("run-detail-load-more-events")
    fireEvent.click(loadMore)

    await waitFor(() => expect(screen.queryByTestId("run-detail-log-banner")).toBeNull())
  })

  it("preserves pruned status on paired Host runs in both the banner and JSON export (WTA-06)", async () => {
    mockAuthority = "host"
    const run = {
      id: "run1",
      workflowId: "wf1",
      status: "succeeded" as const,
      triggerKind: "trigger.manual" as const,
      triggerPayload: {},
      startedAt: 100,
      completedAt: 200,
      prunedAt: 1_700_000_000_000,
      prunedEventCount: 47,
      workflowSnapshot: {
        ...snapshot,
        settings: { ...snapshot.settings, maxCostUsd: 10 },
      },
    }
    hostCall.mockResolvedValue({
      run,
      events: [],
      nextSequence: 0,
      terminal: true,
    })

    const createdBlobs: Blob[] = []
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = jest.fn((blob: Blob) => {
      createdBlobs.push(blob)
      return "blob:test-pruned"
    })
    URL.revokeObjectURL = jest.fn()
    try {
      wrap()
      expect(await screen.findByTestId("run-detail-log-banner")).toHaveTextContent(/47/)
      expect(screen.getByTestId("run-budget")).toHaveTextContent("Budget: — of $10.00")

      await userEvent.click(screen.getByTestId("run-detail-export"))
      await userEvent.click(await screen.findByText("Summary (JSON)"))
      expect(createdBlobs).toHaveLength(1)
      const blobText = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result ?? ""))
        reader.onerror = () => reject(reader.error)
        reader.readAsText(createdBlobs[0])
      })
      const exported = JSON.parse(blobText) as {
        exportMetadata: { completeness: string; source: string; prunedEventCount?: number }
      }
      expect(exported.exportMetadata).toMatchObject({
        completeness: "pruned",
        source: "host",
        prunedEventCount: 47,
      })
    } finally {
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
    }
  })
})
