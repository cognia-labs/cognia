/** @jest-environment jsdom */
import { render } from "@testing-library/react"

let mockQuery = ""
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(mockQuery),
}))
const workflowList = jest.fn()
jest.mock("./workflow-list", () => ({
  WorkflowList: (props: unknown) => {
    workflowList(props)
    return null
  },
}))

import { workflowPushTapHref } from "@/lib/workflow/runs/workflow-push-tap"
import { WorkflowListRoute } from "./workflow-list-route"

const run = { runId: "run-1", workflowId: "wf-1" }

it.each([
  [{ ...run, approvalId: "apr/1" }, { linkedApprovalId: "apr/1", linkedFormId: undefined }],
  [{ ...run, requestId: "hir&1" }, { linkedApprovalId: undefined, linkedFormId: "hir&1" }],
])("hands the list the request a tapped push named: %j", (push, expected) => {
  mockQuery = workflowPushTapHref(push)!.split("?")[1]
  render(<WorkflowListRoute />)
  expect(workflowList).toHaveBeenLastCalledWith(expected)
})

it("opens the plain list without a link", () => {
  mockQuery = ""
  render(<WorkflowListRoute />)
  expect(workflowList).toHaveBeenLastCalledWith({
    linkedApprovalId: undefined,
    linkedFormId: undefined,
  })
})
