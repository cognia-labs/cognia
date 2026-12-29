import { encodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"

const mockInvoke = jest.fn()
jest.mock("@/lib/plugin/core/transport", () => ({
  invokePluginApi: (...args: unknown[]) => mockInvoke(...args),
}))
let mockContext: { invocationId?: string } | undefined
jest.mock("@/lib/plugin/core/invocation-identity", () => ({
  pluginExecutionContext: () => mockContext,
}))
jest.mock("@/lib/plugin/core/invocation-root", () => ({
  invocationSessionId: (id?: string) => (id ? `chat-of-${id}` : undefined),
  resolveInvocationRoot: async (id?: string) => (id ? `/work/${id}` : undefined),
  resolveSessionRoot: async (id: string) => `/work/${id}`,
}))
jest.mock("@/lib/plugin/persistent-processes/place", () => {
  const actual = jest.requireActual("@/lib/plugin/persistent-processes/place")
  return {
    ...actual,
    resolveStartPlace: jest.fn(
      async (_plugin: string, { invocationId, workspace }: StartOrigin) => {
        const root = workspace && "root" in workspace ? workspace.root : `/work/${invocationId}`
        return { root, workspace: root.startsWith("/project/") ? "/project" : root }
      }
    ),
  }
})
const mockSleep = jest.fn<Promise<void>, [number, AbortSignal?]>()
jest.mock("@/lib/sync/scheduling", () => ({
  sleep: (...args: [number, AbortSignal?]) => mockSleep(...args),
}))
const mockSession = jest.fn<Promise<unknown>, [string]>()
jest.mock("@/lib/db/sessions", () => ({ getSession: (id: string) => mockSession(id) }))
const mockPut = jest.fn()
jest.mock("@/lib/db/session-assets", () => ({
  SESSION_ASSET_MAX_BYTES: 1000,
  putSessionAsset: (input: unknown) => mockPut(input),
}))
const mockStat = jest.fn()
const mockWorkspaceChunk = jest.fn()
jest.mock("@/lib/files/workspace-fs", () => ({
  statWorkspaceFile: (...args: unknown[]) => mockStat(...args),
  readWorkspaceFileChunk: (...args: unknown[]) => mockWorkspaceChunk(...args),
}))
const mockShow = jest.fn()
let mockLinks: { showUpload: typeof mockShow } | null
jest.mock("@/lib/modules/ports", () => ({ loadPort: async () => mockLinks }))
const mockConsent = jest.fn()
jest.mock("./api-permission-gate", () => ({
  requireApiPermissionWithConsent: (...args: unknown[]) => mockConsent(...args),
}))

import { readBlobAsArrayBuffer } from "@cognia/ocr/blob-utils"

import { resolveStartPlace, type StartOrigin } from "@/lib/plugin/persistent-processes/place"
import { deliverPluginFile, showDeliveredFile } from "./file-delivery"

const slice = (content: string, offset: number, over: object = {}) => {
  const bytes = new TextEncoder().encode(content).slice(offset, offset + 4)
  return {
    dataBase64: encodeBase64(bytes),
    offset,
    bytesRead: bytes.byteLength,
    size: content.length,
    eof: offset + bytes.byteLength >= content.length,
    version: "v1",
    ...over,
  }
}
const deliver = (options: Parameters<typeof deliverPluginFile>[1]) =>
  deliverPluginFile("dev", options, (name) => (name.endsWith(".mp4") ? "video/mp4" : "text/plain"))

beforeEach(() => {
  jest.clearAllMocks()
  mockContext = undefined
  mockLinks = { showUpload: mockShow }
  mockConsent.mockResolvedValue(undefined)
  mockSleep.mockResolvedValue(undefined)
  mockSession.mockResolvedValue({ id: "chat" })
  mockStat.mockResolvedValue({ exists: true, isDir: false, isSymlink: false, size: 10 })
  mockInvoke.mockImplementation(async (_plugin, _api, { offset }) => slice("0123456789", offset))
  mockWorkspaceChunk.mockImplementation(async (_root, _path, offset) => slice("0123456789", offset))
  mockPut.mockImplementation(async (input) => ({
    ...input,
    byteSize: input.blob.size,
    contentHash: "hash",
  }))
})

it("stores a file from the plugin's data as an attachment, slice by slice", async () => {
  const file = await deliver({ path: "clips/run.mp4", chatSessionId: "chat" })
  expect(mockInvoke.mock.calls.map(([, api, { path, offset }]) => [api, path, offset])).toEqual([
    ["fs:readChunk", "clips/run.mp4", 0],
    ["fs:readChunk", "clips/run.mp4", 4],
    ["fs:readChunk", "clips/run.mp4", 8],
    ["fs:readChunk", "clips/run.mp4", 10],
  ])
  const { sessionId, assetId, filename, blob } = mockPut.mock.calls[0][0]
  expect({ sessionId, filename }).toEqual({ sessionId: "chat", filename: "run.mp4" })
  expect(new TextDecoder().decode(await readBlobAsArrayBuffer(blob))).toBe("0123456789")
  expect(file).toEqual({
    id: assetId,
    chatSessionId: "chat",
    name: "run.mp4",
    mimeType: "video/mp4",
    size: 10,
    sha256: "hash",
  })
})

it("belongs to the tool call that made it, also when another one runs after the question", async () => {
  mockContext = { invocationId: "call-1" }
  mockConsent.mockImplementation(async () => {
    mockContext = { invocationId: "call-2" }
  })
  const file = await deliver({ path: "report.txt", from: "call" })
  expect(file.chatSessionId).toBe("chat-of-call-1")
  expect(mockWorkspaceChunk.mock.calls[0].slice(0, 2)).toEqual(["/work/call-1", "report.txt"])
  expect(mockConsent.mock.calls.map(([, permission]) => permission)).toEqual([
    "filesystem:read",
    "session:write",
  ])
})

it("reads the workspace of a named conversation and gives it the file", async () => {
  const from = { sessionId: "chat-3" }
  await expect(deliver({ path: "out/a.txt", from })).resolves.toMatchObject({
    chatSessionId: "chat-3",
  })
  expect(resolveStartPlace).toHaveBeenCalledWith("dev", {
    workspace: from,
    invocationId: undefined,
  })
})

it("reads a named folder from the workspace around it, where the Host checks the links", async () => {
  const from = { root: "/project/apps/web" }
  await deliver({ path: "out/a.txt", from, chatSessionId: "chat" })
  expect(mockStat).toHaveBeenCalledWith("/project", "apps/web/out/a.txt")
  expect(mockWorkspaceChunk.mock.calls[0]).toEqual([
    "/project",
    "apps/web/out/a.txt",
    0,
    expect.any(Number),
    false,
  ])
})

it.each([
  ["/project/.git", "config", "may hold credentials"],
  ["/home/.ssh", "known_hosts", "may hold credentials"],
  ["/project/apps", "../.git/config", "leaves its folder"],
  ["/project/apps", "web/../../secret.txt", "leaves its folder"],
])("takes nothing out of %s as %s", async (root, path, reason) => {
  await expect(deliver({ path, from: { root }, chatSessionId: "chat" })).rejects.toThrow(reason)
  expect(mockStat).not.toHaveBeenCalled()
})

it("reads nothing without the permission", async () => {
  mockConsent.mockRejectedValue(new Error("no permission"))
  await expect(deliver({ path: "a.mp4", chatSessionId: "chat" })).rejects.toThrow("no permission")
  expect(mockInvoke).not.toHaveBeenCalled()
})

it.each([
  ["grows", { size: 12 }],
  ["is replaced", { version: "v2" }],
  ["is cut", { bytesRead: 0, dataBase64: "", eof: false }],
])("refuses a file that %s while it is read", async (_name, over) => {
  mockInvoke.mockImplementation(async (_plugin, _api, { offset }) =>
    slice("0123456789", offset, offset ? over : {})
  )
  await expect(deliver({ path: "a.mp4", chatSessionId: "chat" })).rejects.toThrow(
    "still being written"
  )
  expect(mockPut).not.toHaveBeenCalled()
})

it("refuses a file that a program goes on writing to after its end was read", async () => {
  let written = "0123"
  mockInvoke.mockImplementation(async (_plugin, _api, { offset }) => slice(written, offset))
  mockSleep.mockImplementation(async () => {
    written = "0123456"
  })
  await expect(deliver({ path: "a.mp4", chatSessionId: "chat" })).rejects.toThrow(
    "still being written"
  )
  expect(mockPut).not.toHaveBeenCalled()
})

it.each([
  ["an empty file", { size: 0, eof: true, bytesRead: 0, dataBase64: "" }, "is empty"],
  ["a file over the limit", { size: 1001 }, "larger than 1000 bytes"],
])("refuses %s before it reads on", async (_name, over, reason) => {
  mockInvoke.mockResolvedValue(slice("0123456789", 0, over))
  await expect(deliver({ path: "a.mp4", chatSessionId: "chat" })).rejects.toThrow(reason)
  expect(mockInvoke).toHaveBeenCalledTimes(1)
})

it.each([
  ["credentials", ".env", {}, "may hold credentials"],
  ["a link", "a.txt", { isSymlink: true }, "not a regular file"],
  ["a folder", "a", { isDir: true }, "not a regular file"],
  ["nothing", "a.txt", { exists: false }, "does not exist"],
])("takes no %s out of a workspace", async (_name, path, stat, reason) => {
  mockStat.mockResolvedValue({ exists: true, isDir: false, isSymlink: false, size: 1, ...stat })
  const from = { sessionId: "chat" }
  await expect(deliver({ path, from })).rejects.toThrow(reason)
  expect(mockWorkspaceChunk).not.toHaveBeenCalled()
})

it("needs an existing conversation, a filename and a media type", async () => {
  await expect(deliver({ path: "a.mp4" })).rejects.toThrow("name the conversation")
  const chat = { path: "a.mp4", chatSessionId: "chat" }
  await expect(deliver({ ...chat, name: "../a.mp4" })).rejects.toThrow("without a path")
  await expect(deliver({ ...chat, mimeType: "video" })).rejects.toThrow("mimeType is invalid")
  mockSession.mockResolvedValue(undefined)
  await expect(deliver(chat)).rejects.toThrow("does not exist")
  expect(mockInvoke).not.toHaveBeenCalled()
})

it("stops when it is cancelled and leaves no attachment", async () => {
  const controller = new AbortController()
  mockInvoke.mockImplementation(async (_plugin, _api, { offset }) => {
    if (offset === 8) controller.abort(new Error("cancelled"))
    return slice("0123456789", offset)
  })
  const { signal } = controller
  await expect(deliver({ path: "a.mp4", chatSessionId: "chat", signal })).rejects.toThrow(
    "cancelled"
  )
  expect(mockPut).not.toHaveBeenCalled()
})

it("shows only what the plugin delivered itself", async () => {
  mockShow.mockResolvedValue(true)
  const file = { id: "plugin-file:dev:1", chatSessionId: "chat" }
  await expect(showDeliveredFile("dev", file)).resolves.toBe(true)
  expect(mockShow).toHaveBeenCalledWith({ sessionId: "chat", assetId: file.id })
  await expect(showDeliveredFile("other", file)).resolves.toBe(false)
  await expect(showDeliveredFile("dev", { ...file, id: "asset-1" })).resolves.toBe(false)
  mockLinks = null
  await expect(showDeliveredFile("dev", file)).resolves.toBe(false)
  expect(mockShow).toHaveBeenCalledTimes(1)
})
