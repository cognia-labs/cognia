import { loadPort } from "@/lib/modules/ports"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { DEFAULT_WORKFLOW_SETTINGS } from "@cognia/plugin-contract/types/workflow/visual"

import type { WorkflowWriteAuthority } from "../remote/write-authority"
import "@/types/modules/ports/workflow-authoring"

let authority: WorkflowWriteAuthority = "local"
jest.mock("../remote/write-authority", () => ({ workflowWriteAuthority: () => authority }))

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  setActiveRuntimeTargetContext("account", "target")
})
afterAll(clearActiveRuntimeTargetContext)

const draft = { name: "Ship it", nodes: [], edges: [], settings: DEFAULT_WORKFLOW_SETTINGS }

describe("workflow-authoring port", () => {
  it.each([
    ["this device owns", "local", 0],
    ["the paired Host owns, and queues it there", "host", 1],
  ] as const)("adds the workflow to a library %s", async (_label, owner, queued) => {
    authority = owner
    const authoring = await loadPort("workflow-authoring")
    const { id } = await authoring!.create(draft)
    expect(await getDb().workflows.get(id)).toMatchObject({ name: "Ship it" })
    expect(await getDb().mobileOutboundQueue.count()).toBe(queued)
  })
})
