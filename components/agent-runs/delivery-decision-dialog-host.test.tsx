import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { requestDeliveryDecisionAnswer } from "@/lib/execution/delivery-decision-request"

import { DeliveryDecisionDialogHost } from "./delivery-decision-dialog-host"

jest.mock("next-intl", () => ({
  useFormatter: () => ({ relativeTime: () => "in 2 days" }),
  useNow: () => new Date(0),
  useTranslations: (namespace?: string) => (key: string, values?: Record<string, unknown>) => {
    const full = namespace ? `${namespace}.${key}` : key
    return values ? `${full}:${JSON.stringify(values)}` : full
  },
}))
jest.mock("@/hooks/use-host-profile", () => ({ useHostProfile: () => "desktop" }))

let detail: { run?: unknown; interrupts: unknown[]; isLoading: boolean }
const mockUseDetail = jest.fn((_runId: string) => detail)
jest.mock("@/hooks/agent-runs/use-execution-run-detail", () => ({
  useExecutionRunDetail: (runId: string) => mockUseDetail(runId),
}))
const mockDispatch = jest.fn()
jest.mock("@/lib/execution/run-control-dispatch", () => ({
  dispatchRunControl: (input: unknown) => mockDispatch(input),
}))

const RUN = { id: "root-1", currentRevision: 4 }
const PENDING = {
  id: "delivery-decision:root-1:d:plan:0",
  runId: "root-1",
  type: "delivery_decision",
  title: "Approve the plan for COG-7",
  status: "pending",
  createdAt: 0,
  expiresAt: 172_800_000,
  deliveryDecision: {
    kind: "plan",
    subject: { kind: "delivery-plan", id: "d" },
    subjectRevision: "plan:1",
  },
}

function open() {
  act(() => {
    expect(requestDeliveryDecisionAnswer({ runId: "root-1", interruptId: PENDING.id })).toBe(true)
  })
}

beforeEach(() => {
  detail = { run: RUN, interrupts: [PENDING], isLoading: false }
  mockUseDetail.mockClear()
  mockDispatch.mockReset()
})

describe("DeliveryDecisionDialogHost", () => {
  it("opens on a request and shows the decision's own form", () => {
    render(<DeliveryDecisionDialogHost />)
    expect(screen.queryByTestId("delivery-decision-dialog")).not.toBeInTheDocument()
    open()
    expect(mockUseDetail).toHaveBeenCalledWith("root-1")
    expect(screen.getByTestId("delivery-decision-dialog")).toBeVisible()
    expect(screen.getByText("Approve the plan for COG-7")).toBeVisible()
    expect(
      screen.getByRole("link", { name: "agentRuns.deliveryDecisionDialog.openRun" })
    ).toHaveAttribute("href", "/agent-runs?run=root-1")
  })

  it("answers through the run control gate as the person, bound to what they saw", async () => {
    mockDispatch.mockResolvedValue({ accepted: true })
    const user = userEvent.setup()
    render(<DeliveryDecisionDialogHost />)
    open()
    await user.click(
      screen.getByRole("button", { name: "agentRuns.deliveryDecision.kinds.plan.approve" })
    )
    expect(mockDispatch).toHaveBeenCalledWith({
      runId: "root-1",
      action: "approve",
      surface: "delivery-decision-dialog",
      hostProfile: "desktop",
      reviewedRun: RUN,
      interruptId: PENDING.id,
      deliveryAnswer: { outcome: "approve" },
    })
    expect(await screen.findByText("agentRuns.deliveryDecisionDialog.answered")).toBeVisible()
  })

  it("shows why the gate refused an answer and keeps the form", async () => {
    mockDispatch.mockResolvedValue({ accepted: false, reason: "revision_conflict" })
    const user = userEvent.setup()
    render(<DeliveryDecisionDialogHost />)
    open()
    await user.click(
      screen.getByRole("button", { name: "agentRuns.deliveryDecision.kinds.plan.approve" })
    )
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "agentRuns.outcome.revision_conflict"
    )
    expect(screen.getByTestId("delivery-decision-form")).toBeVisible()
  })

  it("says a decision that is no longer pending cannot be answered here", () => {
    detail = { run: RUN, interrupts: [{ ...PENDING, status: "approved" }], isLoading: false }
    render(<DeliveryDecisionDialogHost />)
    open()
    expect(screen.getByText("agentRuns.deliveryDecisionDialog.unavailable")).toBeVisible()
    expect(screen.queryByTestId("delivery-decision-form")).not.toBeInTheDocument()
  })

  it("waits for the decision while it loads, and closes", async () => {
    detail = { run: undefined, interrupts: [], isLoading: true }
    render(<DeliveryDecisionDialogHost />)
    open()
    expect(screen.getByText("agentRuns.deliveryDecisionDialog.loading")).toBeVisible()
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "agentRuns.deliveryDecisionDialog.close" }))
    expect(screen.queryByTestId("delivery-decision-dialog")).not.toBeInTheDocument()
  })
})
