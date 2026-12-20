import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createWorkflow } from "@/lib/db/workflows"
import { consumeRunReproHandoff } from "@/lib/workflow/runs/run-repro"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
  type WorkflowRunEventRow,
  type WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"

const pushMock = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
}))

import { RunReproDialog } from "./run-repro-dialog"

const messages = {
  workflows: {
    runs: {
      repro: {
        title: "Reproduce run in editor",
        description: "Select data from {runId} ({version})",
        draftVersion: "draft",
        draftDiffNotice: "Draft changed: +{added} ~{modified} -{removed}",
        redactedSummary: "{count} sensitive field(s) redacted",
        autoRedactToggle: "Auto-redact sensitive fields",
        empty: "No selectable data",
        roleTrigger: "Trigger",
        roleStep: "Step",
        fieldRedactedBadge: "{count} redacted",
        confirmRedaction: "I confirm sensitive fields are redacted",
        cancel: "Cancel",
        openInEditor: "Open in editor ({count})",
      },
    },
  },
}

function makeWorkflow(id: string): VisualWorkflow {
  return {
    id,
    schemaVersion: 2,
    name: "Demo",
    createdAt: 1,
    updatedAt: 1,
    nodes: [
      {
        id: "n_trg",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Start", params: {} },
      },
      {
        id: "n_step",
        type: "io.http",
        typeVersion: 1,
        position: { x: 100, y: 0 },
        data: { label: "HTTP", params: { url: "https://a.test" } },
      },
    ],
    edges: [{ id: "e1", source: "n_trg", target: "n_step" }],
    settings: DEFAULT_WORKFLOW_SETTINGS,
  }
}

describe("RunReproDialog (Gap 1)", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(() => dbFixture.initialize())
  beforeEach(async () => {
    await dbFixture.restore()
    pushMock.mockReset()
  })
  afterAll(() => dbFixture.dispose())

  it("requires redaction confirmation, stages redacted pins, and navigates to editor", async () => {
    const wf = await createWorkflow({ name: "Demo", nodes: makeWorkflow("tmp").nodes, edges: [] })
    const run: WorkflowRunRow = {
      id: "run_r1",
      workflowId: wf.id,
      versionId: "ver_1",
      status: "failed",
      triggerKind: "trigger.manual",
      triggerId: "n_trg",
      triggerPayload: { apiKey: "secret-123", query: "hello" },
      startedAt: 100,
      completedAt: 200,
      workflowSnapshot: makeWorkflow(wf.id),
    }
    const events: WorkflowRunEventRow[] = [
      {
        id: "ev_1",
        runId: run.id,
        sequence: 1,
        ts: 120,
        type: "step_completed",
        stepId: "n_step",
        payload: { output: { ok: true, email: "bob@example.com" } },
      },
    ]
    const onOpenChange = jest.fn()

    render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <RunReproDialog open onOpenChange={onOpenChange} run={run} events={events} />
      </NextIntlClientProvider>
    )

    const openBtn = screen.getByTestId("run-repro-open-editor")
    expect(openBtn).toBeDisabled()

    fireEvent.click(screen.getByTestId("run-repro-confirm-checkbox"))
    expect(openBtn).not.toBeDisabled()

    fireEvent.click(openBtn)
    await waitFor(() =>
      expect(pushMock).toHaveBeenCalledWith(
        `/workflows/editor?id=${encodeURIComponent(wf.id)}&repro=${encodeURIComponent(run.id)}`
      )
    )
    const staged = consumeRunReproHandoff(wf.id, run.id)
    expect(staged?.redactedCount).toBe(2)
    expect(staged?.pinData).toEqual({
      n_trg: { apiKey: "[REDACTED]", query: "hello" },
      n_step: { ok: true, email: "[REDACTED]" },
    })
  })
})
