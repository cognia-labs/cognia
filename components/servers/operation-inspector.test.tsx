/** @jest-environment jsdom */

import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { Operation, OperationEvent } from "@/lib/server-ops/client"
import type { ServerOpsValue } from "./ops-context"

// eslint-disable-next-line no-var -- jest.mock factories hoist above this body.
var mockOps: Partial<ServerOpsValue>
jest.mock("./ops-context", () => ({ useServerOps: () => mockOps }))

import {
  isCancellableOperation,
  OperationInspector,
  SelectedOperationInspector,
} from "./operation-inspector"

const operation = (overrides: Partial<Operation> = {}): Operation => ({
  id: "3f1d2c00-0000-4000-8000-000000000001",
  targetId: "staging",
  kind: "deploy",
  state: "queued",
  request: { targetRevision: 3 },
  result: null,
  error: null,
  createdBy: "operator@example.com",
  createdAt: "2026-08-19T10:00:00.000Z",
  updatedAt: "2026-08-19T10:05:00.000Z",
  ...overrides,
})

function renderInspector(
  value: Operation | null,
  loadEvents?: ((operationId: string) => Promise<OperationEvent[]>) | null,
  targetRevision?: number
) {
  const onCancel = jest.fn()
  const onClose = jest.fn()
  const onOpenChange = jest.fn()
  render(
    <OperationInspector
      operation={value}
      targetRevision={targetRevision}
      loadEvents={loadEvents}
      onOpenChange={onOpenChange}
      onCancel={onCancel}
      onClose={onClose}
    />
  )
  return { onCancel, onClose, onOpenChange }
}

const event = (overrides: Partial<OperationEvent> = {}): OperationEvent => ({
  id: 1,
  operationId: "3f1d2c00-0000-4000-8000-000000000001",
  targetId: "staging",
  state: "queued",
  timestamp: "2026-08-19T10:00:00.000Z",
  message: "operation queued",
  ...overrides,
})

describe("isCancellableOperation", () => {
  it("is true only before an agent claims the operation", () => {
    // Past `queued` the agent holds the target lock and is already changing the
    // host, so a controller-side "cancelled" would be a claim it cannot back.
    expect(isCancellableOperation(operation({ state: "queued" }))).toBe(true)
    for (const state of [
      "validating",
      "preparing",
      "executing",
      "reconciling",
      "succeeded",
    ] as const) {
      expect(isCancellableOperation(operation({ state }))).toBe(false)
    }
  })
})

it("shows the controller's error code and message on a failure", () => {
  // The old panel fetched both and rendered neither, so a failed operation was
  // a red badge with no way to learn why.
  renderInspector(
    operation({
      state: "failed",
      error: { code: "deployment_target_refused", message: "the target names another host" },
    })
  )

  expect(screen.getByText("deployment_target_refused")).toBeInTheDocument()
  expect(screen.getByText("the target names another host")).toBeInTheDocument()
})

it("marks the fact grid as a hairline grid whose children are the facts", () => {
  // Over a wallpaper the grid becomes one translucent plate and the cells go
  // clear (globals.css `[data-hairline-grid] > *`), so the marker must sit on
  // the grid whose direct children are the fact cells. The sheet portals out of
  // the render container, so look it up on the document.
  renderInspector(operation())

  const grid = document.querySelector("[data-hairline-grid]")
  expect(grid?.tagName).toBe("DL")
  expect(grid?.children).toHaveLength(4)
  const createdBy = screen.getByText("operator@example.com")
  expect(createdBy.parentElement?.parentElement).toBe(grid)
})

it("renders the agent's result payload once there is one", () => {
  renderInspector(operation({ state: "succeeded", result: { recoveryPoints: [{ id: "rp-1" }] } }))
  expect(screen.getByText("Result")).toBeInTheDocument()
  expect(screen.getByText(/rp-1/)).toBeInTheDocument()
})

it("omits the result block while the operation has produced none", () => {
  renderInspector(operation())
  expect(screen.queryByText("Result")).not.toBeInTheDocument()
  expect(screen.getByText("Request")).toBeInTheDocument()
})

it("confirms before cancelling and reports the operation id upward", async () => {
  const user = userEvent.setup()
  const { onCancel } = renderInspector(operation())

  await user.click(screen.getByRole("button", { name: "Cancel operation" }))
  // A confirmation step, not a bare button: this is the one control in the
  // inspector that changes controller state.
  expect(screen.getByText("Cancel this queued operation?")).toBeInTheDocument()

  await user.click(screen.getByRole("button", { name: "Cancel operation" }))
  expect(onCancel).toHaveBeenCalledWith("3f1d2c00-0000-4000-8000-000000000001")
})

it("disables cancelling for a claimed operation and says why", () => {
  renderInspector(operation({ state: "executing" }))
  expect(screen.getByRole("button", { name: "Cancel operation" })).toBeDisabled()
  expect(
    screen.getByText(
      "An agent has claimed this operation, so it can no longer be cancelled from here."
    )
  ).toBeInTheDocument()
})

it("says that a lost result is unknown and closes it only after a confirmation", async () => {
  const user = userEvent.setup()
  const { onCancel, onClose } = renderInspector(
    operation({
      state: "reconciling",
      error: { code: "agent_result_unknown", message: "the agent stopped reporting" },
    })
  )

  expect(screen.getByText("Result unknown")).toBeInTheDocument()
  expect(screen.getByText(/so staging may have changed/)).toBeInTheDocument()
  // It may still be running, so it is not offered as cancellable or as failed.
  expect(screen.queryByRole("button", { name: "Cancel operation" })).not.toBeInTheDocument()
  expect(screen.queryByText("agent_result_unknown")).not.toBeInTheDocument()

  await user.click(screen.getByRole("button", { name: "Close without a result" }))
  expect(screen.getByText(/Check staging yourself first/)).toBeInTheDocument()
  expect(onClose).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "Close without a result" }))
  expect(onClose).toHaveBeenCalledWith(operation().id)
  expect(onCancel).not.toHaveBeenCalled()
})

it("marks a preflight of an earlier configuration as out of date", () => {
  const preflight = operation({ kind: "preflight", state: "succeeded" })
  renderInspector(preflight, null, 4)
  expect(
    screen.getByText(
      "This check covered configuration revision 3. The target is now at revision 4, so run preflight again."
    )
  ).toBeInTheDocument()
})

it.each([
  ["a preflight of the current revision", "preflight", 3],
  ["a preflight while the revision is not known", "preflight", 0],
  ["a deploy, which changed the target when it ran", "deploy", 4],
])("does not call %s out of date", (_, kind, revision) => {
  renderInspector(operation({ kind, state: "succeeded" }), null, revision)
  expect(screen.queryByText("This check is out of date")).not.toBeInTheDocument()
})

describe("SelectedOperationInspector", () => {
  it("follows the operation instead of freezing it at the click", async () => {
    const user = userEvent.setup()
    const picked = operation({ state: "executing" })
    mockOps = {
      operations: [{ ...picked, state: "reconciling" }],
      serverById: () => null,
      listOperationEvents: null,
      cancelOperation: jest.fn().mockResolvedValue(undefined),
      closeOperation: jest.fn().mockResolvedValue(undefined),
    }
    const onDeselect = jest.fn()
    const { rerender } = render(
      <SelectedOperationInspector selected={picked} onDeselect={onDeselect} />
    )
    await user.click(screen.getByRole("button", { name: "Close without a result" }))
    await user.click(screen.getByRole("button", { name: "Close without a result" }))
    expect(mockOps.closeOperation).toHaveBeenCalledWith(picked.id)
    expect(onDeselect).toHaveBeenCalled()

    mockOps = { ...mockOps, operations: [{ ...picked, state: "succeeded" }] }
    rerender(<SelectedOperationInspector selected={picked} onDeselect={onDeselect} />)
    expect(screen.getByText("Succeeded")).toBeInTheDocument()

    // Older than the history page: what was picked is all there is.
    mockOps = { ...mockOps, operations: [] }
    rerender(<SelectedOperationInspector selected={picked} onDeselect={onDeselect} />)
    expect(screen.getByText("Executing")).toBeInTheDocument()
  })
})

it("renders nothing when no operation is selected", () => {
  renderInspector(null)
  expect(screen.queryByText("Request")).not.toBeInTheDocument()
})

describe("timeline", () => {
  it("renders the controller's state-change trail in order", async () => {
    const loadEvents = jest
      .fn()
      .mockResolvedValue([
        event({ id: 1, state: "queued", message: "operation queued" }),
        event({ id: 2, state: "executing", message: "operation executing" }),
      ])
    renderInspector(operation({ state: "executing" }), loadEvents)

    await waitFor(() => expect(loadEvents).toHaveBeenCalledWith(operation().id))
    expect(await screen.findByText("operation queued")).toBeInTheDocument()
    expect(screen.getByText("operation executing")).toBeInTheDocument()
  })

  it("says the trail is empty rather than implying nothing happened", async () => {
    // An operation opened from history has no stream events to accumulate, so
    // a blank section would read as "nothing happened".
    renderInspector(operation(), jest.fn().mockResolvedValue([]))
    expect(
      await screen.findByText(
        "The controller has not recorded a state change for this operation yet."
      )
    ).toBeInTheDocument()
  })

  it("reports a failed trail load inline instead of as a toast", async () => {
    renderInspector(operation(), jest.fn().mockRejectedValue(new Error("gone")))
    expect(
      await screen.findByText("The state-change trail could not be loaded.")
    ).toBeInTheDocument()
  })

  it("shows the empty note when disconnected rather than calling nothing", () => {
    renderInspector(operation(), null)
    expect(
      screen.getByText("The controller has not recorded a state change for this operation yet.")
    ).toBeInTheDocument()
  })
})
