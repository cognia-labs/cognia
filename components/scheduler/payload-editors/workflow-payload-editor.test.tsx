/**
 * @jest-environment jsdom
 *
 * Component tests for the `workflow` structured payload editor. The workflow
 * list is injected through `loadWorkflows` so no Dexie is touched;
 * `useLiveQuery` is stubbed to run each query once. Converters are covered in
 * `workflow-im-push-editors.test.tsx`.
 */

import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { useState } from "react"
import { WorkflowPayloadEditor } from "./workflow-payload-editor"
import { EMPTY_WORKFLOW_DRAFT, type WorkflowDraft } from "./types"

jest.mock("dexie-react-hooks", () => {
  const { useEffect, useState } = jest.requireActual<typeof import("react")>("react")
  return {
    useLiveQuery: (query: () => Promise<unknown>, deps: unknown[]) => {
      const [value, setValue] = useState<unknown>()
      useEffect(() => {
        let current = true
        void query().then((next) => current && setValue(next))
        return () => {
          current = false
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, deps)
      return value
    },
  }
})
const readinessMock = jest.fn(async (_id: string, _environment?: string) => "ready")
jest.mock("@/lib/workflow/runtime/local-host-ref", () => ({
  workflowTaskReadiness: (id: string, environment?: string) => readinessMock(id, environment),
}))
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    workflows: { toArray: async () => [{ id: "wf-db", name: "From Dexie" }] },
  }),
}))

const messages = {
  scheduler: {
    payload: {
      workflow: {
        workflowId: "Workflow",
        workflowPlaceholder: "Pick a workflow",
        noWorkflows: "No workflows",
        workflowIdManual: "Workflow id",
        workflowIdManualPlaceholder: "paste id",
        unknownWorkflowHint: "unknown id",
        deploymentHelp: "needs deployment",
        environment: "Environment",
        triggerId: "Trigger node id",
        triggerIdPlaceholder: "Optional",
        triggerIdHelp: "cron node",
        inputs: "Inputs (JSON)",
        inputsHelp: "payload",
        idempotencyKey: "Idempotency key",
        idempotencyKeyPlaceholder: "default",
        idempotencyKeyHelp: "reuse",
      },
      imPush: {
        conversationKey: "Conversation key",
        conversationKeyPlaceholder: "lark:oc",
        conversationKeyHelp: "bound conversation",
        text: "Message",
        textPlaceholder: "text",
        textIgnoredHint: "ignored while segments",
        segments: "Raw segments",
        segmentsHelp: "advanced",
        idempotencyKey: "Idempotency key",
        idempotencyKeyPlaceholder: "default",
        guardrails: "guardrails",
      },
      errors: {
        workflowIdRequired: "Workflow is required",
        inputsInvalidJson: "Inputs must be valid JSON",
        conversationKeyRequired: "Conversation key is required",
        segmentsInvalid: "Segments invalid",
        imPushTextRequired: "Message text is required",
      },
    },
  },
}

function wrap(ui: React.ReactNode) {
  return (
    <NextIntlClientProvider locale="en" messages={messages}>
      {ui}
    </NextIntlClientProvider>
  )
}

beforeEach(() => readinessMock.mockReset().mockResolvedValue("ready"))

describe("WorkflowPayloadEditor", () => {
  it("lists workflows from the loader and accepts a pasted id with a hint", async () => {
    function Host() {
      const [draft, setDraft] = useState<WorkflowDraft>({ ...EMPTY_WORKFLOW_DRAFT })
      return (
        <WorkflowPayloadEditor
          draft={draft}
          onDraftChange={setDraft}
          loadWorkflows={async () => [{ id: "wf-a", name: "Alpha" }]}
        />
      )
    }
    render(wrap(<Host />))
    await act(async () => {})
    const idInput = screen.getByTestId(
      "workflow-payload-editor-workflow-id-input"
    ) as HTMLInputElement
    fireEvent.change(idInput, { target: { value: "wf-zzz" } })
    expect(idInput.value).toBe("wf-zzz")
    expect(await screen.findByText(/not in the local workflow list/)).toBeInTheDocument()

    fireEvent.change(screen.getByTestId("workflow-payload-editor-environment-input"), {
      target: { value: "staging" },
    })
    fireEvent.change(screen.getByTestId("workflow-payload-editor-trigger-id-input"), {
      target: { value: "trig" },
    })
    fireEvent.change(screen.getByTestId("workflow-payload-editor-inputs-input"), {
      target: { value: '{"a":1}' },
    })
    fireEvent.change(screen.getByTestId("workflow-payload-editor-idempotency-input"), {
      target: { value: "key" },
    })
    expect(
      (screen.getByTestId("workflow-payload-editor-idempotency-input") as HTMLInputElement).value
    ).toBe("key")
  })

  it("renders field errors and lists the workflows of this device", async () => {
    render(
      wrap(
        <WorkflowPayloadEditor
          draft={{ ...EMPTY_WORKFLOW_DRAFT, workflowId: "wf-db", inputsJson: "{" }}
          onDraftChange={() => {}}
          errors={{ workflowId: "workflowIdRequired", inputsJson: "inputsInvalidJson" }}
        />
      )
    )
    expect(screen.getByText(/Workflow is required/)).toBeInTheDocument()
    expect(screen.getByText(/Inputs must be valid JSON/)).toBeInTheDocument()
    // The local list knows this id, so there is no hint about an unknown one.
    await act(async () => {})
    expect(screen.queryByText(/not in the local workflow list/)).not.toBeInTheDocument()
  })

  it.each([
    ["not-published", undefined, "not published to production"],
    ["not-published", "staging", "not published to staging"],
    ["pinned-elsewhere", undefined, "set to run on another Host"],
  ])("says that a known workflow is %s (%s)", async (readiness, environment, text) => {
    readinessMock.mockResolvedValue(readiness)
    render(
      wrap(
        <WorkflowPayloadEditor
          draft={{
            ...EMPTY_WORKFLOW_DRAFT,
            workflowId: "wf-db",
            environment: environment ?? "",
          }}
          onDraftChange={() => {}}
        />
      )
    )
    expect(await screen.findByRole("status")).toHaveTextContent(text)
    expect(readinessMock).toHaveBeenLastCalledWith("wf-db", environment)
  })

  it("does not judge an id that may belong to another Host", async () => {
    readinessMock.mockResolvedValue("not-published")
    render(
      wrap(
        <WorkflowPayloadEditor
          draft={{ ...EMPTY_WORKFLOW_DRAFT, workflowId: "wf-remote" }}
          onDraftChange={() => {}}
        />
      )
    )
    await act(async () => {})
    expect(readinessMock).not.toHaveBeenCalled()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.getByText(/needs an active deployment/)).toBeInTheDocument()
  })
})
