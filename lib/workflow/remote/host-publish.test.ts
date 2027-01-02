import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
} from "@cognia/plugin-contract/types/workflow/visual"

const call = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: { call: (...args: unknown[]) => call(...args) },
}))
const withInteractiveApproval = jest.fn(async (_command: string, args: object) => ({
  ...args,
  adminLease: "lease",
}))
jest.mock("@/lib/tauri/interactive-approval", () => ({
  withInteractiveApproval: (command: string, args: object) =>
    withInteractiveApproval(command, args),
}))
const settled = jest.fn()
jest.mock("./host-writes", () => ({
  awaitWorkflowHostWritesSettled: (...args: unknown[]) => settled(...args),
}))

import { workflowDefinitionDigest } from "./definition"
import { publishWorkflowOnHost } from "./host-publish"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  jest.clearAllMocks()
  settled.mockResolvedValue({ outcome: "settled" })
  await getDb().workflows.put({ ...workflow, folderId: "root" })
})
afterAll(dbFixture.dispose)

const workflow: VisualWorkflow = {
  id: "wf_phone",
  schemaVersion: 2,
  name: "Phone draft",
  createdAt: 1,
  updatedAt: 2,
  nodes: [],
  edges: [],
  settings: DEFAULT_WORKFLOW_SETTINGS,
}
const answer = {
  published: {
    at: 9,
    toolName: "wf_phone_draft",
    versionId: "v1",
    deploymentId: "d1",
    deploymentRevision: 1,
  },
  interface: { inputSchema: { type: "object" } },
}

describe("publishWorkflowOnHost", () => {
  it("asks the Host to publish the definition on screen, and shows the answer at once", async () => {
    call.mockResolvedValue(answer)
    await expect(
      publishWorkflowOnHost(workflow, { versionName: "Baseline", releaseNotes: "First" })
    ).resolves.toEqual({ status: "published", ...answer })
    expect(settled).toHaveBeenCalledWith("wf_phone", { timeoutMs: 15_000 })
    expect(call.mock.calls).toEqual([
      [
        "workflow_publish",
        {
          id: "wf_phone",
          definitionDigest: workflowDefinitionDigest(workflow),
          versionName: "Baseline",
          releaseNotes: "First",
          adminLease: "lease",
        },
      ],
    ])
    expect(await getDb().workflows.get("wf_phone")).toMatchObject(answer)
  })

  it.each([
    [{ outcome: "pending" }, { status: "host-pending" }],
    [
      {
        outcome: "refused",
        command: "workflow_update",
        reason: "host_write_refused",
        error: "400 bad request",
      },
      { status: "refused", reason: "host_write_refused", detail: "400 bad request" },
    ],
  ])("publishes nothing while the Host lacks the last save: %j", async (settlement, outcome) => {
    settled.mockResolvedValue(settlement)
    await expect(publishWorkflowOnHost(workflow)).resolves.toEqual(outcome)
    expect(withInteractiveApproval).not.toHaveBeenCalled()
    expect(call).not.toHaveBeenCalled()
  })

  it("hands back the Host's refusal, and leaves the row unpublished", async () => {
    call.mockRejectedValue(
      Object.assign(new Error("draft_changed: not the definition the caller has"), {
        code: "workflow_run_rejected",
      })
    )
    await expect(publishWorkflowOnHost(workflow)).resolves.toEqual({
      status: "refused",
      reason: "draft_changed",
      detail: "not the definition the caller has",
    })
    expect((await getDb().workflows.get("wf_phone"))?.published).toBeUndefined()
  })

  it("lets a Host that waits for a person, and a lost connection, reach the caller", async () => {
    withInteractiveApproval.mockRejectedValueOnce(new HostConsentRequiredError("consent", "42"))
    await expect(publishWorkflowOnHost(workflow)).rejects.toMatchObject({ consentCode: "42" })
    expect(call).not.toHaveBeenCalled()
    call.mockRejectedValue(new Error("offline"))
    await expect(publishWorkflowOnHost(workflow)).rejects.toThrow("offline")
  })
})
