import type { Transport } from "@/lib/tauri/transport-types"
import type { WorkflowFolder } from "@/types/workflow/folder"

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { RETRIEVAL_CONTENT_PROTOCOL_VERSION } from "@/lib/sync/handlers/base"

import { syncWorkflowFolders } from "./workflow-folders"

const pendingIds = new Set<string>()
jest.mock("../remote/host-writes", () => ({
  pendingWorkflowHostWriteIds: jest.fn(async () => new Set(pendingIds)),
}))

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  pendingIds.clear()
})
afterAll(dbFixture.dispose)

const folder = (id: string, name: string, updatedAt: number): WorkflowFolder => ({
  id,
  name,
  parentFolderId: "root",
  createdAt: 1,
  updatedAt,
})

function transport(rows: WorkflowFolder[], deleted_ids: string[] = []): Transport {
  return {
    call: jest.fn(async () => ({ rows, deleted_ids, next_since: 60 })),
    subscribe: jest.fn(() => () => {}),
  } as unknown as Transport
}

describe("syncWorkflowFolders", () => {
  it("mirrors the Host's folders, and drops the ones it deleted", async () => {
    await getDb().workflowFolders.put(folder("wff_gone", "Gone", 5))
    const host = transport([folder("wff_a", "Reports", 50)], ["wff_gone"])
    await expect(syncWorkflowFolders(host, { since: 10 })).resolves.toMatchObject({
      ok: true,
      result: { nextSince: 60 },
    })
    expect(host.call).toHaveBeenCalledWith("sync_pull", {
      table: "workflowFolders",
      since: 10,
      content_protocol_version: RETRIEVAL_CONTENT_PROTOCOL_VERSION,
    })
    expect(await getDb().workflowFolders.toArray()).toEqual([
      expect.objectContaining(folder("wff_a", "Reports", 50)),
    ])
  })

  it("keeps a folder this client is still sending, and asks for the Host's row again", async () => {
    pendingIds.add("wff_a")
    await getDb().workflowFolders.put(folder("wff_a", "Renamed here", 55))
    await expect(
      syncWorkflowFolders(transport([folder("wff_a", "Reports", 40)]), { since: 10 })
    ).resolves.toMatchObject({ ok: true, result: { applied: 0, nextSince: 39 } })
    expect((await getDb().workflowFolders.get("wff_a"))?.name).toBe("Renamed here")
  })
})
