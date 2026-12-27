/**
 * @jest-environment jsdom
 */
import { act, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { createEditorStore } from "@/lib/workflow/editor/store"
import type { SingleStepUpstream } from "@/lib/workflow/remote/run-rejection"
import type { VisualWorkflow, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"

import { useUpstreamConfirm, type ConfirmUpstream } from "./upstream-confirm"

const node = (id: string, type: string, extra: Partial<WorkflowNode> = {}): WorkflowNode => ({
  id,
  type: type as WorkflowNode["type"],
  typeVersion: 1,
  position: { x: 0, y: 0 },
  data: { label: `Label ${id}`, params: {} },
  ...extra,
})

const store = createEditorStore({
  id: "wf",
  schemaVersion: 2,
  name: "W",
  createdAt: 1,
  updatedAt: 1,
  nodes: [
    node("n_send", "action.connector.send"),
    node("n_loop", "flow.loop"),
    node("n_rm", "action.fs.delete", { parentId: "n_loop" }),
    node("n_set", "flow.set"),
    node("n_pin", "flow.set"),
    node("n_old", "flow.set"),
  ],
  edges: [],
  settings: {
    errorPolicy: "stop",
    timeoutMs: 1,
    concurrency: 1,
    retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
  },
} as VisualWorkflow)

let confirm: ConfirmUpstream
function Shell() {
  const upstream = useUpstreamConfirm(store)
  // eslint-disable-next-line react-hooks/globals -- hands the hook's function to the test
  confirm = upstream.confirm
  return upstream.dialog
}

function ask(upstream: SingleStepUpstream): Promise<boolean> {
  let answer: Promise<boolean> = Promise.resolve(false)
  act(() => {
    answer = confirm(upstream)
  })
  return answer
}

const UPSTREAM = { runs: ["n_send", "n_loop", "n_set"], pinned: ["n_pin"], reused: ["n_old"] }

it("lists what runs for real, what it can do, and where other data comes from", async () => {
  render(<Shell />)
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  const answer = ask(UPSTREAM)
  expect(screen.getByRole("heading")).toHaveTextContent("3 earlier steps run too")
  expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "Label n_sendExternal send",
    // A loop does what the steps in it do.
    "Label n_loopDestructive data change",
    "Label n_set",
  ])
  expect(screen.getByText(/pinned data from: Label n_pin/)).toBeInTheDocument()
  expect(screen.getByText(/latest run of: Label n_old/)).toBeInTheDocument()

  await userEvent.click(screen.getByRole("button", { name: "Run 4 steps" }))
  await expect(answer).resolves.toBe(true)
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
})

it("takes closing the dialog for a no", async () => {
  render(<Shell />)
  const cancelled = ask(UPSTREAM)
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }))
  await expect(cancelled).resolves.toBe(false)
  const escaped = ask(UPSTREAM)
  await userEvent.keyboard("{Escape}")
  await expect(escaped).resolves.toBe(false)
})
