import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import { workflowContentOf } from "./content"

const workflow = {
  id: "wf_1",
  schemaVersion: 2,
  name: "Report",
  folderId: "folder_1",
  tags: ["daily"],
  createdAt: 1,
  updatedAt: 2,
  nodes: [],
  edges: [],
  settings: {} as VisualWorkflow["settings"],
  published: { at: 1, toolName: "wf_report" },
  triggerPauses: { cron: 1 },
  readOnly: true,
} satisfies VisualWorkflow

it("takes what the workflow is and nothing of the row that holds it", () => {
  const content = workflowContentOf(workflow)
  expect(content).toMatchObject({ name: "Report", nodes: [], edges: [] })
  for (const field of ["id", "folderId", "tags", "published", "triggerPauses", "readOnly"]) {
    expect(content).not.toHaveProperty(field)
  }
})

it("names the fields the source lacks, so they are cleared on the row it is laid over", () => {
  const row = { ...workflow, variables: { REGION: "eu" }, description: "Old" }
  expect({ ...row, ...workflowContentOf(workflow) }).toMatchObject({
    variables: undefined,
    description: undefined,
    folderId: "folder_1",
  })
})
