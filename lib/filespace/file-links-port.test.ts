import { port } from "./file-links-port"

const mockCopy = jest.fn()
jest.mock("./copy-link", () => ({
  copyConversationFileLink: (...args: unknown[]) => mockCopy(...args),
}))

const mockOpen = jest.fn()
jest.mock("./open", () => ({ openFileSpacePath: (args: unknown) => mockOpen(args) }))
jest.mock("./sources", () => ({
  listFileSpaceDexieEntries: async () => ({
    uploads: [
      { sourceId: "a", path: "/uploads/clip~1.mp4" },
      { sourceId: "b", path: "/uploads/clip~2.mp4" },
    ],
    artifacts: [],
  }),
}))

describe("the conversation-file-links port", () => {
  it("copies through the FileSpace link writer and passes its answer back", async () => {
    mockCopy.mockResolvedValueOnce("outside")
    const input = { sessionId: "s1", path: "src/a.ts", line: 3 }
    await expect(port.copyLink(input)).resolves.toBe("outside")
    expect(mockCopy).toHaveBeenCalledWith(input)
  })

  it("brings the upload forward by its id, for two may have the same name", async () => {
    mockOpen.mockResolvedValueOnce("opened").mockResolvedValueOnce("session-changed")
    await expect(port.showUpload({ sessionId: "s1", assetId: "b" })).resolves.toBe(true)
    expect(mockOpen).toHaveBeenCalledWith({ sessionId: "s1", path: "/uploads/clip~2.mp4" })
    await expect(port.showUpload({ sessionId: "s1", assetId: "b" })).resolves.toBe(false)
    await expect(port.showUpload({ sessionId: "s1", assetId: "gone" })).resolves.toBe(false)
    expect(mockOpen).toHaveBeenCalledTimes(2)
  })
})
