import "fake-indexeddb/auto"

import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { WorkflowRow } from "@cognia/plugin-contract/types/workflow/visual"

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

const dbFixture = createDbTestFixture()
beforeAll(() => dbFixture.initialize())
beforeEach(async () => {
  mockDelete.mockReset().mockResolvedValue(undefined)
  await dbFixture.restore()
})
afterAll(() => dbFixture.dispose())

it("removes the keys only the deleted workflow used, and no other kind of secret", async () => {
  await getDb().workflows.bulkPut([
    workflow("wf_a", SHARED, OWN, "keyring:ns:key"),
    workflow("wf_copy", SHARED),
  ])
  await deleteUnusedHttpCredentials(workflow("wf_a", SHARED, OWN, "keyring:ns:key"))
  expect(mockDelete.mock.calls.map(([id]) => id)).toEqual([OWN])
})

it("does not fail the delete when the keyring is locked", async () => {
  mockDelete.mockRejectedValue(new Error("locked"))
  await expect(deleteUnusedHttpCredentials(workflow("wf_a", OWN))).resolves.toBeUndefined()
})
