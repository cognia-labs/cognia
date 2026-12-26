jest.mock("./workflows", () => ({ syncWorkflows: jest.fn() }))
jest.mock("./workflow-folders", () => ({ syncWorkflowFolders: jest.fn() }))

import { syncHandlers } from "./sync-handlers"
import { syncWorkflowFolders } from "./workflow-folders"
import { syncWorkflows } from "./workflows"

describe("workflow sync handlers", () => {
  it("contributes the pulls and leaves reading to the host", () => {
    expect(syncHandlers).toEqual({
      workflows: { pull: syncWorkflows },
      workflowFolders: { pull: syncWorkflowFolders },
    })
  })
})
