import type { StoredMessage } from "@cognia/agent-config-types"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { prepareSharedImportBatch, sharedImportMetadata } from "./shared-import-batch"

const TARGET = { localSessionId: "s", orgId: "org", workspaceId: "ws" }
const ENDPOINT = { baseUrl: "https://collab.example" }

async function putMessage(id: string, patch: Partial<StoredMessage> = {}) {
  await getDb().messages.put({
    id,
    sessionId: "s",
    role: "user",
    parts: [{ type: "text", text: id }],
    createdAt: 1,
    ...patch,
  })
}
const digest = async (target = TARGET, client: { baseUrl?: string } = ENDPOINT) =>
  (await prepareSharedImportBatch(client, target)).digest

const restoreDb = setupDbTestFixture()
beforeEach(async () => {
  await restoreDb()
  await getDb().sessions.put({ id: "s", title: "Chat", createdAt: 1, updatedAt: 1 })
  await putMessage("m2", { createdAt: 2 })
  await putMessage("m1", { createdAt: 1 })
})

it("counts what goes and names what stays behind", async () => {
  await putMessage("m3", {
    createdAt: 3,
    parts: [
      { type: "text", text: "private" },
      { type: "file", url: "data:,x", mediaType: "text/plain" },
    ],
    metadata: {
      personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
    },
  } as never)
  await putMessage("m4", {
    createdAt: 4,
    parts: [{ type: "file", url: "data:,y", mediaType: "text/plain" }],
  } as never)
  await putMessage("m5", { createdAt: 5, parts: [], metadata: { deletedAt: 9 } } as never)
  const batch = await prepareSharedImportBatch(ENDPOINT, TARGET)
  expect(batch.messages.map((message) => message.id)).toEqual(["m1", "m2", "m3", "m4"])
  expect(batch).toMatchObject({
    endpoint: ENDPOINT.baseUrl,
    origin: "local",
    withheldMessageIds: ["m3"],
    recalledCount: 1,
    // The withheld message's file does not go.
    attachmentCount: 1,
  })
  expect(JSON.stringify(batch.messages)).not.toContain("private")
  expect(JSON.stringify(batch.source)).toContain("private")
})

it("gives the same conversation and target the same digest, whatever else changed", async () => {
  const before = await digest()
  await getDb().sessions.update("s", { title: "Renamed", updatedAt: 9 })
  await getDb().messages.update("m1", { metadata: { usage: { tokens: 3 } } })
  await expect(digest()).resolves.toBe(before)
})

it.each([
  ["an edit", () => getDb().messages.update("m1", { parts: [{ type: "text", text: "x" }] })],
  ["a deletion", () => getDb().messages.delete("m1")],
  ["a new message", () => putMessage("m9", { createdAt: 9 })],
  [
    "a new citation",
    () =>
      getDb().messages.update("m1", {
        metadata: { mentions: [{ kind: "entity", id: "session:other", label: "Other" }] },
      }),
  ],
  [
    "content becoming personal",
    () =>
      getDb().messages.update("m1", {
        metadata: {
          personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
        },
      }),
  ],
])("gives %s another digest", async (_name, change) => {
  const before = await digest()
  await change()
  await expect(digest()).resolves.not.toBe(before)
})

it("ties the digest to the workspace, org and service", async () => {
  const digests = await Promise.all([
    digest(),
    digest({ ...TARGET, workspaceId: "ws2" }),
    digest({ ...TARGET, orgId: "org2" }),
    digest(TARGET, { baseUrl: "https://other.example" }),
  ])
  expect(new Set(digests).size).toBe(4)
})

it("carries a message's citations and continuation, nothing else of its metadata", () => {
  expect(sharedImportMetadata({ metadata: { usage: { tokens: 1 } } } as never)).toBeUndefined()
  expect(
    sharedImportMetadata({
      metadata: { usage: { tokens: 1 }, continuationOf: "request" },
    } as never)
  ).toEqual({ continuationOf: "request" })
})
