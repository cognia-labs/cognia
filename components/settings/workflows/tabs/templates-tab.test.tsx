/**
 * @jest-environment jsdom
 */

import React from "react"
import { fireEvent, render, screen } from "@testing-library/react"

import { TemplatesTab } from "./templates-tab"
import { WORKFLOW_NODE_GROUP_PAYLOAD_KIND } from "@cognia/plugin-sdk/templates"

const mockCreate = jest.fn()
let mockDefinitions: unknown[] = []
let mockLegacyTemplates: unknown[] = []

jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => mockLegacyTemplates,
}))

jest.mock("@/hooks/use-template-catalog", () => ({
  useTemplateCatalog: () => ({ definitions: mockDefinitions, revision: 1 }),
}))

jest.mock("@/hooks/workflow/use-create-from-template", () => ({
  useCreateFromTemplate: () => ({ create: mockCreate, creating: undefined }),
}))

jest.mock("@/components/workflow/library/workflow-card", () => ({
  WorkflowCard: ({ workflow }: { workflow: { name: string } }) => <div>{workflow.name}</div>,
}))

describe("workflow template library", () => {
  beforeEach(() => {
    mockDefinitions = []
    mockLegacyTemplates = []
    mockCreate.mockReset()
  })

  it("falls back to legacy workflow templates while the unified catalog is empty", () => {
    mockLegacyTemplates = [{ id: "legacy", name: "Legacy workflow" }]

    render(<TemplatesTab />)

    expect(screen.getByText("Legacy workflow")).toBeInTheDocument()
  })

  it("does not offer a node group as a workflow to create", () => {
    mockDefinitions = [
      {
        id: "group",
        domain: "workflow",
        contentHash: "g",
        payload: { kind: WORKFLOW_NODE_GROUP_PAYLOAD_KIND, nodes: [], edges: [] },
        metadata: { name: "Retry block" },
        provenance: {},
      },
    ]
    render(<TemplatesTab />)
    expect(screen.queryByText("Retry block")).not.toBeInTheDocument()
  })

  it("creates a workflow from a catalog template", () => {
    const definition = {
      id: "workflow.review",
      version: "1.0.0",
      revision: 1,
      contentHash: "a".repeat(64),
      metadata: { name: "Review flow", description: "Review changes" },
      provenance: { trust: "verified-publisher" },
    }
    mockDefinitions = [definition]

    render(<TemplatesTab />)
    fireEvent.click(screen.getByRole("button", { name: "Create workflow" }))

    expect(mockCreate).toHaveBeenCalledWith(definition)
  })
})
