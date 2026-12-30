import type { UIMessage } from "ai"

const rows: UIMessage[] = []
let mode: "local" | "timeline" = "timeline"
let hostKeeps = true
let mountIsLocal = false
const materialize = jest.fn(async (message: UIMessage) => message)

jest.mock("@/lib/db/messages", () => ({ listMessages: async () => rows }))
jest.mock("@/lib/chat/media/normalize-message-media", () => ({
  materializeMessageMedia: (message: UIMessage) => materialize(message),
}))
jest.mock("@/lib/sync/session-history", () => ({
  hydrateSessionHistory: async () => ({ applied: 0, total: 0, mode }),
}))
jest.mock("@/lib/tauri/transport-instance", () => ({ transport: {} }))
jest.mock("../../config/host-config-mount", () => ({
  hostConfigCatalogMountIsLocal: () => mountIsLocal,
}))
jest.mock("./remote-host-configs", () => ({ hostSupportsRunRecords: () => hostKeeps }))

import { prepareRunRecord, RUN_RECORD_MAX_BYTES } from "./run-record"

const row = (id: string, role: UIMessage["role"], text = id): UIMessage => ({
  id,
  role,
  parts: [{ type: "text", text }],
  metadata: { createdAt: 1 },
})
const reply = { messageId: "a-new", metadata: { run: { providerId: "external" } } }
const prepare = (over: Partial<Parameters<typeof prepareRunRecord>[0]> = {}) =>
  prepareRunRecord({ chatSessionId: "s1", questionId: "q2", reply, ...over })
const sent = async (over?: Partial<Parameters<typeof prepareRunRecord>[0]>) =>
  (await prepare(over))?.record.messages.map((message) => message.id)

beforeEach(() => {
  mode = "timeline"
  hostKeeps = true
  mountIsLocal = false
  materialize.mockReset().mockImplementation(async (message) => message)
  rows.splice(0, rows.length, row("q1", "user"), row("a1", "assistant"), row("q2", "user"))
})

it("sends the question, and the ones before it that nothing answered", async () => {
  await expect(sent()).resolves.toEqual(["q2"])

  rows.splice(2, 0, row("q-failed", "user"))
  await expect(sent()).resolves.toEqual(["q-failed", "q2"])
})

it("sends the whole conversation, once, when the Host holds nothing of it", async () => {
  mode = "local"
  rows.push(row("a2", "assistant"))

  await expect(prepare({ activeBranches: { q1: "a1" } })).resolves.toMatchObject({
    wholeHistory: true,
    record: {
      messages: [{ id: "q1" }, { id: "a1" }, { id: "q2" }, { id: "a2" }],
      activeBranches: { q1: "a1" },
      questionId: "q2",
      reply,
    },
  })
})

it("leaves the choice of variants to a Host that holds the conversation", async () => {
  const prepared = await prepare({
    activeBranches: { q1: "a1" },
    branch: { kind: "regenerate" },
  })

  expect(prepared).toMatchObject({
    wholeHistory: false,
    record: { branch: { kind: "regenerate" } },
  })
  expect(prepared?.record).not.toHaveProperty("activeBranches")
})

it("sends pictures inline, and a message whose picture is gone as it is", async () => {
  mode = "local"
  materialize.mockImplementation(async (message) => {
    if (message.id === "q1") throw new Error("handoff_attachment_unavailable")
    return { ...message, parts: [{ type: "text", text: "inline" }] }
  })

  const prepared = await prepare()

  expect(prepared?.record.messages.map((message) => message.parts[0])).toEqual([
    { type: "text", text: "q1" },
    { type: "text", text: "inline" },
    { type: "text", text: "inline" },
  ])
})

it("keeps the turn on this page when it does not fit into one request", async () => {
  // Three bytes a character on the wire.
  rows[2] = row("q2", "user", "长".repeat(RUN_RECORD_MAX_BYTES / 3))

  await expect(prepare()).resolves.toBeNull()
})

it("keeps the turn on this page for a Host that does not store turns, or is this process", async () => {
  hostKeeps = false
  await expect(prepare()).resolves.toBeNull()

  hostKeeps = true
  mountIsLocal = true
  await expect(prepare()).resolves.toBeNull()
})
