jest.mock("@/lib/files/save-export", () => ({ saveExport: jest.fn() }))
jest.mock("@/lib/platform/detect", () => ({
  isHeadlessHost: () => false,
  isCapacitor: jest.fn(() => false),
  isTauri: jest.fn(() => false),
}))
jest.mock("@/lib/files/file-bridge", () => ({
  pickAndReadBinaryFiles: jest.fn(),
  saveBinaryFileAs: jest.fn(),
}))

const mockDeliver = jest.fn()
jest.mock("./file-delivery", () => ({
  deliverPluginFile: (...args: unknown[]) => mockDeliver(...args),
  showDeliveredFile: jest.fn(async () => true),
}))

import { pickAndReadBinaryFiles, saveBinaryFileAs } from "@/lib/files/file-bridge"
import { saveExport } from "@/lib/files/save-export"
import { isCapacitor, isTauri } from "@/lib/platform/detect"
import { initializePluginPermissions } from "./permission-api"
import { authorizePluginAttachment, createFilesAPI, revokePluginFileHandles } from "./files-api"

const pick = jest.mocked(pickAndReadBinaryFiles)
const save = jest.mocked(saveBinaryFileAs)
const saveMobile = jest.mocked(saveExport)
const onCapacitor = jest.mocked(isCapacitor)
const onTauri = jest.mocked(isTauri)

beforeEach(() => {
  jest.clearAllMocks()
  initializePluginPermissions("office", ["filesystem:read", "filesystem:write"])
  initializePluginPermissions("other", ["filesystem:read"])
  revokePluginFileHandles("office")
  revokePluginFileHandles("other")
})

it("returns bytes without exposing the selected filesystem path", async () => {
  pick.mockResolvedValue([
    { name: "book.xlsx", path: "/secret/book.xlsx", bytes: new Uint8Array([1, 2]) },
  ])
  const [file] = await createFilesAPI("office").open({ accept: [".xlsx"], maxBytes: 10 })
  expect(file).toMatchObject({ name: "book.xlsx", size: 2, bytes: new Uint8Array([1, 2]) })
  expect(file).not.toHaveProperty("path")
})

it("rejects oversized files", async () => {
  pick.mockResolvedValue([{ name: "book.xlsx", path: "", bytes: new Uint8Array([1, 2]) }])
  await expect(createFilesAPI("office").open({ maxBytes: 1 })).rejects.toThrow("maxBytes")
})

it("returns an empty list when the user cancels file selection", async () => {
  pick.mockResolvedValue([])
  await expect(createFilesAPI("office").open({ accept: [".xlsx"] })).resolves.toEqual([])
})

it("enforces extension and MIME accept filters after selection", async () => {
  pick.mockResolvedValue([
    { name: "notes.txt", path: "/secret/notes.txt", bytes: new Uint8Array([1]) },
  ])
  await expect(createFilesAPI("office").open({ accept: [".xlsx"] })).rejects.toThrow(
    "accepted types"
  )

  pick.mockResolvedValue([
    { name: "book.xlsx", path: "/secret/book.xlsx", bytes: new Uint8Array([1]) },
  ])
  await expect(
    createFilesAPI("office").open({
      accept: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    })
  ).resolves.toHaveLength(1)
})

it("scopes attachment handles to the authorized plugin", async () => {
  const handle = authorizePluginAttachment("office", {
    name: "book.xlsx",
    mimeType: "application/octet-stream",
    size: 1,
    bytes: new Uint8Array([7]),
  })
  await expect(createFilesAPI("office").readAttachment(handle)).resolves.toMatchObject({
    name: "book.xlsx",
  })
  await expect(createFilesAPI("other").readAttachment(handle)).rejects.toThrow("not authorized")
})

it("saves bytes through the cross-platform bridge", async () => {
  save.mockResolvedValue(true)
  await expect(
    createFilesAPI("office").save({
      suggestedName: "book.xlsx",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array([9]),
    })
  ).resolves.toEqual({ saved: true, platform: "web", location: "downloads" })
})

it("reports a cancelled desktop save dialog as not saved", async () => {
  onTauri.mockReturnValueOnce(true)
  save.mockResolvedValue(false)
  await expect(
    createFilesAPI("office").save({
      suggestedName: "book.xlsx",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array([9]),
    })
  ).resolves.toEqual({ saved: false })
})

it("writes into Documents on mobile instead of a download anchor the WebView ignores", async () => {
  onCapacitor.mockReturnValue(true)
  saveMobile.mockResolvedValue({
    kind: "saved",
    platform: "mobile",
    location: "file:///Documents/cognia/exports/book.xlsx",
    filename: "book.xlsx",
  })
  await expect(
    createFilesAPI("office").save({
      suggestedName: "book.xlsx",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array([9]),
    })
  ).resolves.toEqual({
    saved: true,
    platform: "mobile",
    location: "file:///Documents/cognia/exports/book.xlsx",
  })
  expect(saveMobile).toHaveBeenCalledWith(
    expect.objectContaining({ filename: "book.xlsx", mimeType: "application/octet-stream" })
  )
  expect(save).not.toHaveBeenCalled()

  saveMobile.mockResolvedValue({ kind: "error", message: "disk full" })
  await expect(
    createFilesAPI("office").save({
      suggestedName: "book.xlsx",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array([9]),
    })
  ).rejects.toThrow("disk full")
  onCapacitor.mockReturnValue(false)
})

it("rejects save suggestions that try to expose a filesystem path", async () => {
  await expect(
    createFilesAPI("office").save({
      suggestedName: "../book.xlsx",
      mimeType: "application/octet-stream",
      bytes: new Uint8Array([9]),
    })
  ).rejects.toThrow("without a path")
  expect(save).not.toHaveBeenCalled()
})

it("Q1 marked message attachment bytes are withheld while picker handles stay unchanged", async () => {
  const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
  await fixture.initialize()
  try {
    const { getDb } = await import("@/lib/db/schema")
    const { bindPluginAttachmentMessage } = await import("./files-api")
    const file = {
      name: "private.txt",
      mimeType: "text/plain",
      size: 1,
      bytes: new Uint8Array([7]),
    }
    const handle = authorizePluginAttachment("office", file)
    expect(await createFilesAPI("office").readAttachment(handle)).toMatchObject(file)
    await getDb().messages.put({
      id: "q1-attachment",
      sessionId: "q1",
      role: "user",
      parts: [],
      metadata: {
        personalMarks: [{ person: { kind: "local-person" }, source: "Q1", markedAt: 1 }],
      },
    } as never)
    bindPluginAttachmentMessage(handle, "q1-attachment")
    const hidden = await createFilesAPI("office").readAttachment(handle)
    expect(hidden.bytes).toHaveLength(0)
    expect(hidden.name).not.toContain("private")
  } finally {
    await fixture.dispose()
  }
})

test("evicts oldest attachment handles when entry cap is exceeded", async () => {
  const handles: string[] = []
  for (let i = 0; i < 66; i += 1) {
    handles.push(
      authorizePluginAttachment("office", {
        name: `f-${i}.txt`,
        mimeType: "text/plain",
        size: 1,
        bytes: new Uint8Array([i & 0xff]),
      })
    )
  }
  const api = createFilesAPI("office")
  await expect(api.readAttachment(handles[0]!)).rejects.toThrow("not authorized")
  await expect(api.readAttachment(handles[65]!)).resolves.toMatchObject({ name: "f-65.txt" })
  revokePluginFileHandles("office")
})

it("delivers a file with the media type of its name, and says why it could not", async () => {
  mockDeliver.mockImplementationOnce(async (_plugin, _options, mimeTypeOf) => ({
    mimeType: mimeTypeOf("run.mp4"),
  }))
  const options = { path: "run.mp4", chatSessionId: "chat" }
  await expect(createFilesAPI("office").deliver(options)).resolves.toEqual({
    mimeType: "video/mp4",
  })
  mockDeliver.mockRejectedValueOnce(new Error('"run.mp4" is empty'))
  await expect(createFilesAPI("office").deliver(options)).rejects.toThrow(
    'files.deliver failed: "run.mp4" is empty'
  )
})

it("passes a cancelled delivery on as it is", async () => {
  const signal = AbortSignal.abort(new DOMException("stop", "AbortError"))
  mockDeliver.mockRejectedValueOnce(new Error("late"))
  await expect(
    createFilesAPI("office").deliver({ path: "run.mp4", chatSessionId: "chat", signal })
  ).rejects.toMatchObject({ name: "AbortError" })
})

it("shows a delivered file only with access to conversations", async () => {
  const file = { id: "plugin-file:office:1", chatSessionId: "chat" }
  expect(() => createFilesAPI("office").showDelivered(file)).toThrow("session:read")
  initializePluginPermissions("office", ["session:read"])
  await expect(createFilesAPI("office").showDelivered(file)).resolves.toBe(true)
})
