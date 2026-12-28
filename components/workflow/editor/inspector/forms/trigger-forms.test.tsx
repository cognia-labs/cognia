import { useState } from "react"
import { act, fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import {
  recordTriggerRegistration,
  resetWorkflowTriggerHealthForTest,
} from "@/lib/workflow/runtime/trigger-registration-health"
import { createEditorStore } from "@/lib/workflow/editor/store"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type WorkflowEdge,
  type WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"
import { InspectorExpressionProvider } from "./shared/inspector-context"

const mockGetWebhookUrl = jest.fn<Promise<string | null>, [string, string]>()
jest.mock("@/lib/workflow/runtime/webhook-bridge", () => ({
  getWebhookUrl: (workflowId: string, triggerId: string) =>
    mockGetWebhookUrl(workflowId, triggerId),
}))

import {
  ManualTriggerConfig,
  CronConfig,
  ConnectorInboundConfig,
  ConnectorSystemTriggerConfig,
  IntegrationEventTriggerConfig,
  ChatMessageTriggerConfig,
  GoalCompletedTriggerConfig,
  WorkflowCompletedTriggerConfig,
  WebhookTriggerConfig,
  TeamTriggerConfig,
  DesktopEventTriggerConfig,
} from "./trigger-forms"

describe("trigger-forms export surface", () => {
  it("exports its workflow inspector forms", () => {
    expect(
      [
        ManualTriggerConfig,
        CronConfig,
        ConnectorInboundConfig,
        ConnectorSystemTriggerConfig,
        IntegrationEventTriggerConfig,
        ChatMessageTriggerConfig,
        GoalCompletedTriggerConfig,
        WorkflowCompletedTriggerConfig,
        WebhookTriggerConfig,
        TeamTriggerConfig,
        DesktopEventTriggerConfig,
      ].every((form) => typeof form === "function")
    ).toBe(true)
  })
})

describe("DesktopEventTriggerConfig", () => {
  beforeEach(() => resetWorkflowTriggerHealthForTest())

  it("says whether this computer listens for the published trigger, and why not", () => {
    const store = createEditorStore({
      id: "wf_1",
      name: "wf",
      schemaVersion: 2,
      createdAt: 0,
      updatedAt: 0,
      nodes: [
        {
          id: "ui",
          type: "trigger.desktop.event",
          typeVersion: 1,
          position: { x: 0, y: 0 },
          data: { label: "ui", params: {} },
        },
      ],
      edges: [],
      settings: DEFAULT_WORKFLOW_SETTINGS,
    })
    render(
      <InspectorExpressionProvider store={store} currentNodeId="ui">
        <DesktopEventTriggerConfig params={{}} onChange={jest.fn()} />
      </InspectorExpressionProvider>
    )
    const note = screen.getByRole("status")
    expect(note).toHaveTextContent(/nothing listens yet/i)
    const trigger = { workflowId: "wf_1", triggerId: "ui" }
    act(() => recordTriggerRegistration({ ...trigger, status: "failed", error: "no permission" }))
    expect(note).toHaveTextContent("no permission")
    act(() => recordTriggerRegistration({ ...trigger, status: "registered" }))
    expect(note).toHaveTextContent(/this computer listens/i)
  })
})

describe("WebhookTriggerConfig", () => {
  beforeEach(() => {
    resetWorkflowTriggerHealthForTest()
    mockGetWebhookUrl.mockReset().mockResolvedValue(null)
  })

  function editorOf(options: { replies?: boolean } = {}) {
    const node = (id: string, type: WorkflowNode["type"]): WorkflowNode => ({
      id,
      type,
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: id, params: {} },
    })
    return createEditorStore({
      id: "wf_1",
      name: "wf",
      schemaVersion: 2,
      createdAt: 0,
      updatedAt: 0,
      nodes: [node("hook", "trigger.webhook"), node("reply", "io.webhook.respond")],
      edges: options.replies
        ? ([{ id: "e", source: "hook", target: "reply" }] as WorkflowEdge[])
        : [],
      settings: DEFAULT_WORKFLOW_SETTINGS,
    })
  }

  async function renderForm(
    params: Record<string, unknown>,
    store = editorOf(),
    onChange = jest.fn()
  ) {
    const view = render(
      <InspectorExpressionProvider store={store} currentNodeId="hook">
        <WebhookTriggerConfig params={params} onChange={onChange} />
      </InspectorExpressionProvider>
    )
    await act(async () => {})
    return { ...view, onChange }
  }

  it("shows the deployed address and asks again only when the registration changes", async () => {
    await renderForm({ path: "incoming" })
    expect(screen.getByRole("status")).toHaveTextContent(/publish the workflow/i)
    expect(mockGetWebhookUrl).toHaveBeenCalledTimes(1)

    await act(async () => {
      recordTriggerRegistration({ workflowId: "wf_2", triggerId: "hook", status: "registered" })
    })
    expect(mockGetWebhookUrl).toHaveBeenCalledTimes(1)

    mockGetWebhookUrl.mockResolvedValue("http://127.0.0.1:5001/webhook/incoming")
    await act(async () => {
      recordTriggerRegistration({ workflowId: "wf_1", triggerId: "hook", status: "registered" })
    })
    expect(mockGetWebhookUrl).toHaveBeenLastCalledWith("wf_1", "hook")
    expect(screen.getByRole("status")).toHaveTextContent("http://127.0.0.1:5001/webhook/incoming")
    expect(screen.getByRole("status")).not.toHaveTextContent(/draft uses/i)
  })

  it("says when the draft would move the address", async () => {
    mockGetWebhookUrl.mockResolvedValue("http://127.0.0.1:5001/webhook/incoming")
    await renderForm({ path: "/Renamed/" })
    expect(screen.getByRole("status")).toHaveTextContent("http://127.0.0.1:5001/webhook/incoming")
    expect(screen.getByRole("status")).toHaveTextContent(/draft uses the path \/webhook\/renamed/i)
  })

  it.each([
    ["failed", /could not be registered: path taken/i],
    ["paired-host", /host you are paired with/i],
    ["unhosted", /no host runs this workflow/i],
  ] as const)("says why a %s webhook has no address", async (status, text) => {
    recordTriggerRegistration({
      workflowId: "wf_1",
      triggerId: "hook",
      status,
      ...(status === "failed" ? { error: "path taken" } : {}),
    })
    await renderForm({ path: "incoming" })
    expect(screen.getByRole("status")).toHaveTextContent(text)
  })

  it("names the whole time a caller may wait when the trigger leads to a reply step", async () => {
    const { container, onChange } = await renderForm(
      { path: "incoming", responseTimeoutMs: 60_000 },
      editorOf({ replies: true })
    )
    const field = container.querySelector('[data-field="responseTimeoutMs"]')!
    expect(field).toHaveTextContent(/waits 70 seconds at most/i)
    const input = field.querySelector("input")!
    expect(input).toHaveValue(60_000)
    expect([input.min, input.max]).toEqual(["1000", "300000"])
    fireEvent.change(input, { target: { value: "90000" } })
    expect(onChange).toHaveBeenCalledWith({ path: "incoming", responseTimeoutMs: 90_000 })
  })

  it("says the wait is not used when the trigger leads to no reply step", async () => {
    const { container } = await renderForm({ path: "incoming" })
    expect(container.querySelector('[data-field="responseTimeoutMs"]')).toHaveTextContent(
      /leads to no enabled "webhook respond" step/i
    )
  })

  it("says a request without a delivery id always starts a run", async () => {
    const { container } = await renderForm({ path: "incoming" })
    expect(container.querySelector('[data-field="deliveryIdHeader"]')).toHaveTextContent(
      /always starts a new run/i
    )
  })

  it("edits the delivery id header that keys a retried delivery", () => {
    const onChange = jest.fn()
    const { container } = render(
      <WebhookTriggerConfig params={{ path: "incoming" }} onChange={onChange} />
    )
    const input = container.querySelector('[data-field="deliveryIdHeader"] input')
    if (!input) throw new Error("no delivery id header field")
    fireEvent.change(input, { target: { value: "X-GitHub-Delivery" } })
    expect(onChange).toHaveBeenCalledWith({
      path: "incoming",
      deliveryIdHeader: "X-GitHub-Delivery",
    })
  })
})

describe("CronConfig", () => {
  it("renders catch-up window and max missed runs controls for bounded-all policy", () => {
    const onChange = jest.fn()
    const { getByTestId } = render(
      <CronConfig
        params={{
          cron: "0 * * * *",
          timezone: "UTC",
          missedRunPolicy: "bounded-all",
          catchupWindowMs: 900_000,
          maxMissedRuns: 3,
        }}
        onChange={onChange}
      />
    )
    const windowInput = getByTestId("workflow-cron-catchup-window") as HTMLInputElement
    expect(windowInput.value).toBe("15")
    fireEvent.change(windowInput, { target: { value: "30" } })
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        missedRunPolicy: "bounded-all",
        catchupWindowMs: 1_800_000,
      })
    )

    const maxInput = getByTestId("workflow-cron-max-missed") as HTMLInputElement
    expect(maxInput.value).toBe("3")
    fireEvent.change(maxInput, { target: { value: "7" } })
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        missedRunPolicy: "bounded-all",
        maxMissedRuns: 7,
      })
    )
  })
})

describe("list fields", () => {
  it.each([
    [ConnectorInboundConfig, "senderIds"],
    [ConnectorInboundConfig, "keywords"],
    [IntegrationEventTriggerConfig, "eventTypes"],
  ])("%o keeps every character typed into %s", async (Form, key) => {
    const user = userEvent.setup()
    const saved = jest.fn()
    function Harness() {
      const [params, setParams] = useState<Record<string, unknown>>({ [key]: ["first"] })
      return (
        <Form
          params={params}
          onChange={(next) => {
            saved(next)
            setParams(next)
          }}
        />
      )
    }
    const { container } = render(<Harness />)
    const box = container.querySelector<HTMLInputElement>(`[data-field="${key}"] input`)!
    await user.type(box, ", two words,third")
    expect(box).toHaveValue("first, two words,third")
    expect(saved).toHaveBeenLastCalledWith({ [key]: ["first", "two words", "third"] })
    await user.clear(box)
    expect(saved).toHaveBeenLastCalledWith({ [key]: undefined })
  })
})
