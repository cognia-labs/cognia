import { buildSendContent } from "./send-content"

const mockLoadDispatch = jest.fn()
jest.mock("./dispatch", () => {
  mockLoadDispatch()
  return {
    buildAttachmentBlocks: jest.fn(async () => ({
      blocks: [{ type: "text", text: "file" }],
      rejected: [],
      manifest: [],
      tokens: 1,
    })),
  }
})

it("keeps text-only sends independent of extraction and preserves file order and query", async () => {
  await expect(buildSendContent("  hello  ", [])).resolves.toEqual({
    content: "hello",
    rejected: [],
    manifest: [],
    tokens: 0,
  })
  expect(mockLoadDispatch).not.toHaveBeenCalled()
  const files = [{ filename: "readme.txt" }]
  const result = await buildSendContent("  question  ", files)
  expect(mockLoadDispatch).toHaveBeenCalledTimes(1)
  expect(jest.requireMock("./dispatch").buildAttachmentBlocks).toHaveBeenCalledWith(files, {
    query: "question",
  })
  expect(result.content).toEqual([
    { type: "text", text: "file" },
    { type: "text", text: "question" },
  ])
  expect(result.tokens).toBe(1)
})
