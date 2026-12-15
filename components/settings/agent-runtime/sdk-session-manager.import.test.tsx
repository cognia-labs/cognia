import { createDbTestFixture } from "@/lib/db/test-fixture"
import { persistMessages, listMessages } from "@/lib/db/messages"
import { getDb } from "@/lib/db/schema"
import { foldSdkSessionMessages } from "./sdk-session-manager"

const mockMatch = jest.fn((..._args: unknown[]) => [])
jest.mock("@/lib/workflow/runtime/trigger-subscriptions", () => ({
  findMatchingWorkflows: (...args: unknown[]) => mockMatch(...args),
}))
const fixture = createDbTestFixture({ seeded: false })
beforeAll(fixture.initialize)
afterAll(fixture.dispose)

it("persists parent and fork under unique stable local IDs without replaying automation", async () => {
  for (const id of ["parent", "child"]) {
    await getDb().sessions.put({ id, title: id, createdAt: 1, updatedAt: 1 } as never)
    const events = [
      {
        type: "user",
        session_id: id,
        uuid: "user-shared",
        message: { role: "user", content: "hello" },
      },
      {
        type: "assistant",
        session_id: id,
        uuid: id + "-assistant",
        message: {
          role: "assistant",
          id: "model-shared",
          content: [{ type: "text", text: "answer" }],
        },
      },
    ]
    for (let i = 0; i < 2; i++)
      await persistMessages(id, foldSdkSessionMessages(events, "unavailable", id).messages)
  }
  expect(await listMessages("parent")).toHaveLength(2)
  expect(await listMessages("child")).toHaveLength(2)
  expect(mockMatch).not.toHaveBeenCalled()
  const child = await listMessages("child")
  await persistMessages("child", [], { deleteIds: child.map((row) => row.id) })
  const parent = await listMessages("parent")
  expect(parent).toHaveLength(2)
  expect(parent[1].metadata).toMatchObject({
    sdkMessageId: "model-shared",
    engineEntry: { entryId: "parent-assistant" },
  })
  await persistMessages("parent", [
    ...parent,
    { id: "live", role: "user", parts: [{ type: "text", text: "new prompt" }] },
  ])
  expect(mockMatch).toHaveBeenCalledTimes(1)
})

it("retains images, mixed files and unavailable attachment markers without creating tool-result prompts", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "YQ==" } }
  const doc = {
    type: "document",
    title: "report.pdf",
    source: { type: "base64", media_type: "application/pdf", data: "Yg==" },
  }
  const { messages } = foldSdkSessionMessages(
    [
      [image],
      [{ type: "text", text: "hello" }, image, doc],
      [{ type: "document", source: { type: "file", file_id: "f" } }],
      [{ type: "tool_result", tool_use_id: "t", content: "result" }],
    ].map((content, i) => ({ type: "user", uuid: "u" + i, message: { content } })),
    "unavailable"
  )
  expect(messages.map((m) => m.parts)).toMatchObject([
    [{ type: "file", url: "data:image/png;base64,YQ==" }],
    [
      { type: "text", text: "hello" },
      { type: "file", mediaType: "image/png" },
      { type: "file", filename: "report.pdf", mediaType: "application/pdf" },
    ],
    [{ type: "text", text: "unavailable" }],
  ])
})

it.each([1000, 10000])("imports %i historical entries without duplicate rows", (count) => {
  const events = Array.from({ length: count }, (_, i) =>
    i % 2
      ? {
          type: "assistant",
          uuid: String(i),
          message: { id: "model-" + i, content: [{ type: "text", text: "answer" }] },
        }
      : { type: "user", uuid: String(i), message: { content: "prompt" } }
  )
  expect(foldSdkSessionMessages([...events, events[0]], "unavailable").messages).toHaveLength(count)
})
