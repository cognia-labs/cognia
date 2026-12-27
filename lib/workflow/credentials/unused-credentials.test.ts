import "fake-indexeddb/auto"

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { WorkflowAppRelease } from "@/types/workflow/app"
import type {
  WorkflowDependencyLock,
  WorkflowVersion,
} from "@cognia/plugin-contract/types/workflow/deployment"
import type { WorkflowRow, WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

const mockDelete = jest.fn<Promise<void>, [string]>()
jest.mock("@/lib/credentials/http-credential-store", () => ({
  deleteHttpCredential: (id: string) => mockDelete(id),
}))

import { deleteUnusedHttpCredentials } from "./unused-credentials"

const SHARED = "wfcred_aaaaaaaaaaaaaaaaaaaaa"
const OWN = "wfcred_bbbbbbbbbbbbbbbbbbbbb"

const workflow = (id: string, ...ids: string[]) =>
  ({
    id,
    name: id,
    nodes: [],
    edges: [],
    credentials: Object.fromEntries(ids.map((key) => [key, { id: key, name: key }])),
  }) as unknown as WorkflowRow

const version = (id: string, workflowId: string, ...ids: string[]) =>
  ({ id, workflowId, definition: workflow(workflowId, ...ids) }) as WorkflowVersion

const lockOn = (versionId: string, dependencyLock?: WorkflowDependencyLock) =>
  ({
    workflows: { n_sub: { versionId, ...(dependencyLock ? { dependencyLock } : {}) } },
    indexes: {},
  }) as unknown as WorkflowDependencyLock

const removedKeys = () => mockDelete.mock.calls.map(([id]) => id).sort()

const dbFixture = createDbTestFixture()
beforeAll(() => dbFixture.initialize())
beforeEach(async () => {
  mockDelete.mockReset().mockResolvedValue(undefined)
  await dbFixture.restore()
  await getDb().workflows.clear()
})
afterAll(() => dbFixture.dispose())

it("removes the keys only the deleted workflow used, and no other kind of secret", async () => {
  await getDb().workflows.put(workflow("wf_copy", SHARED))
  await deleteUnusedHttpCredentials([workflow("wf_a", SHARED, OWN, "keyring:ns:key")])
  expect(removedKeys()).toEqual([OWN])
})

// The draft of A no longer names the key, but the version in production does.
it("keeps a key a version of another workflow still sends", async () => {
  await getDb().workflows.put(workflow("wf_a"))
  await getDb().workflowVersions.put(version("wfv_a1", "wf_a", SHARED))
  await deleteUnusedHttpCredentials([workflow("wf_copy", SHARED)])
  expect(removedKeys()).toEqual([])
})

it("keeps the keys of a deleted sub-workflow while an App release has it locked", async () => {
  await getDb().workflows.put(workflow("wf_parent"))
  await getDb().workflowVersions.bulkPut([
    version("wfv_child", "wf_child", SHARED),
    version("wfv_grandchild", "wf_grandchild", OWN),
  ])
  await getDb().workflowAppReleases.put({
    id: "wfar_1",
    workflowId: "wf_parent",
    dependencyLock: lockOn("wfv_child", lockOn("wfv_grandchild")),
  } as unknown as WorkflowAppRelease)
  await deleteUnusedHttpCredentials([workflow("wf_child", SHARED)])
  expect(removedKeys()).toEqual([])

  // The parent was the last one that could reach them.
  await getDb().workflows.delete("wf_parent")
  await deleteUnusedHttpCredentials([workflow("wf_parent")])
  expect(removedKeys()).toEqual([SHARED, OWN])
})

it("keeps what a run in progress uses until it has ended or was told to stop", async () => {
  const run = {
    id: "run_1",
    workflowId: "wf_draft",
    status: "waiting",
    startedAt: 1,
    workflowSnapshot: workflow("wf_draft", OWN),
    dependencyLock: lockOn("wfv_child"),
  } as unknown as WorkflowRunRow
  await getDb().workflowRuns.put(run)
  await getDb().workflowVersions.put(version("wfv_child", "wf_child", SHARED))
  await deleteUnusedHttpCredentials([workflow("wf_x", OWN, SHARED)])
  expect(removedKeys()).toEqual([])

  await getDb().workflowRuns.put({ ...run, cancelRequestedAt: 2 })
  await deleteUnusedHttpCredentials([workflow("wf_x", OWN)])
  expect(removedKeys()).toEqual([SHARED, OWN])
})

it("tries every key and says why one stayed", async () => {
  mockDelete.mockImplementation(async (id) => {
    if (id === SHARED) throw new Error("locked")
  })
  await expect(deleteUnusedHttpCredentials([workflow("wf_a", SHARED, OWN)])).rejects.toThrow(
    "locked"
  )
  expect(removedKeys()).toEqual([SHARED, OWN])
})
