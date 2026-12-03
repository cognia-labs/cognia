import { render, screen } from "@testing-library/react"

jest.mock("@/components/workflow/approvals/approvals-ops-view", () => ({
  WorkflowApprovalsOpsView: () => <div data-testid="mock-approvals-ops" />,
}))

import WorkflowApprovalsPage from "./page"

describe("WorkflowApprovalsPage", () => {
  it("mounts WorkflowApprovalsOpsView", () => {
    render(<WorkflowApprovalsPage />)
    expect(screen.getByTestId("mock-approvals-ops")).toBeInTheDocument()
  })
})
