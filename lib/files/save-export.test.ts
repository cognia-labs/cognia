/**
 * @jest-environment jsdom
 */
import { encodeBase64 } from "@/lib/share/encoding"
import { waitFor } from "@testing-library/react"

const isTauriMock = jest.fn().mockReturnValue(false)
const isCapacitorMock = jest.fn().mockReturnValue(false)
jest.mock("@/lib/platform/detect", () => ({
  isTauri: () => isTauriMock(),
  isCapacitor: () => isCapacitorMock(),
}))

const registerDialogPathInRustMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/files/allowed-roots-sync", () => ({
  registerDialogPathInRust: (...a: unknown[]) => registerDialogPathInRustMock(...a),
}))

const capWriteFileMock = jest.fn()
const capAppendFileMock = jest.fn()
const capDeleteFileMock = jest.fn()
const capListDirMock = jest.fn()
const capMkdirMock = jest.fn()
jest.mock("@/lib/capacitor/filesystem", () => ({
  writeFile: (opts: unknown) => capWriteFileMock(opts),
  appendFile: (opts: unknown) => capAppendFileMock(opts),
  deleteFile: (opts: unknown) => capDeleteFileMock(opts),
  listDir: (opts: unknown) => capListDirMock(opts),
  mkdir: (opts: unknown) => capMkdirMock(opts),
}))

function dirEntries(...names: string[]) {
  return {
    kind: "ok",
    value: names.map((name) => ({ name, type: "file", size: 1, mtime: 0, uri: `file:///${name}` })),
  }
}

const downloadBlobMock = jest.fn()
jest.mock("@/lib/files/download", () => ({
  downloadBlob: (...a: unknown[]) => downloadBlobMock(...a),
}))

const saveDialogMock = jest.fn()
jest.mock("@tauri-apps/plugin-dialog", () => ({ save: (args: unknown) => saveDialogMock(args) }), {
  virtual: true,
})

const fsWriteTextFileMock = jest.fn().mockResolvedValue(undefined)
const fsWriteFileMock = jest.fn().mockResolvedValue(undefined)
jest.mock(
  "@tauri-apps/plugin-fs",
  () => ({
    writeTextFile: (...a: unknown[]) => fsWriteTextFileMock(...a),
    writeFile: (...a: unknown[]) => fsWriteFileMock(...a),
  }),
  { virtual: true }
)

import { saveExport, saveExportStream } from "./save-export"
import { decodeBase64 } from "@/lib/share/encoding"

beforeEach(() => {
  isTauriMock.mockReset().mockReturnValue(false)
  isCapacitorMock.mockReset().mockReturnValue(false)
  registerDialogPathInRustMock.mockClear()
  capWriteFileMock.mockReset()
  capAppendFileMock.mockReset().mockResolvedValue({ kind: "ok", value: null })
  capDeleteFileMock.mockReset().mockResolvedValue({ kind: "ok", value: null })
  capListDirMock.mockReset().mockResolvedValue(dirEntries())
  capMkdirMock.mockReset().mockResolvedValue({ kind: "ok", value: null })
  downloadBlobMock.mockReset()
  saveDialogMock.mockReset()
  fsWriteTextFileMock.mockReset().mockResolvedValue(undefined)
  fsWriteFileMock.mockReset().mockResolvedValue(undefined)
})

describe("saveExport — Tauri", () => {
  beforeEach(() => isTauriMock.mockReturnValue(true))

  it.each([
    ["/repo", "/repo/out.md"],
    ["/repo/", "/repo/out.md"],
    ["/repo///", "/repo/out.md"],
  ])("opens the dialog inside %s", async (defaultDirectory, expected) => {
    saveDialogMock.mockResolvedValueOnce(expected)

    await saveExport({
      filename: "out.md",
      data: "# hi",
      mimeType: "text/markdown",
      defaultDirectory,
    })

    // Without a directory the dialog lands wherever the OS left it, which is
    // rarely the project the caller means. A trailing slash must not double up.
    expect(saveDialogMock.mock.calls[0][0].defaultPath).toBe(expected)
  })

  it("falls back to a bare filename with no directory hint", async () => {
    saveDialogMock.mockResolvedValueOnce("/picked/out.md")

    await saveExport({ filename: "out.md", data: "# hi", mimeType: "text/markdown" })

    expect(saveDialogMock.mock.calls[0][0].defaultPath).toBe("out.md")
  })

  it("writes a string via writeTextFile and registers the chosen path", async () => {
    saveDialogMock.mockResolvedValueOnce("/picked/out.md")
    const res = await saveExport({ filename: "out.md", data: "# hi", mimeType: "text/markdown" })
    expect(registerDialogPathInRustMock).toHaveBeenCalledWith("/picked/out.md")
    expect(fsWriteTextFileMock).toHaveBeenCalledWith("/picked/out.md", "# hi")
    expect(res).toEqual({
      kind: "saved",
      platform: "tauri",
      location: "/picked/out.md",
      filename: "out.md",
      confirmation: "written",
    })
  })

  it("writes binary data via writeFile", async () => {
    saveDialogMock.mockResolvedValueOnce("/picked/out.zip")
    const bytes = new Uint8Array([1, 2, 3])
    const res = await saveExport({ filename: "out.zip", data: bytes, mimeType: "application/zip" })
    expect(fsWriteFileMock).toHaveBeenCalledWith("/picked/out.zip", bytes)
    expect(res).toMatchObject({ kind: "saved", platform: "tauri" })
  })

  it("returns cancelled when the dialog is dismissed", async () => {
    saveDialogMock.mockResolvedValueOnce(null)
    const res = await saveExport({ filename: "out.md", data: "x", mimeType: "text/markdown" })
    expect(res).toEqual({ kind: "cancelled" })
    expect(fsWriteTextFileMock).not.toHaveBeenCalled()
  })

  it("does not grant a path or write when the target changes while the save dialog is open", async () => {
    let choose!: (path: string) => void
    let current = true
    saveDialogMock.mockReturnValueOnce(
      new Promise((resolve) => {
        choose = resolve
      })
    )
    const result = saveExport({
      filename: "x.bin",
      data: new Uint8Array([255]),
      mimeType: "application/octet-stream",
      shouldContinue: () => current,
    })
    await waitFor(() => expect(saveDialogMock).toHaveBeenCalled())
    current = false
    choose("/picked/x.bin")
    expect(await result).toEqual({ kind: "cancelled" })
    expect(registerDialogPathInRustMock).not.toHaveBeenCalled()
    expect(fsWriteFileMock).not.toHaveBeenCalled()
  })

  it("rechecks target validity after path registration before writing", async () => {
    let complete!: () => void
    let current = true
    saveDialogMock.mockResolvedValueOnce("/picked/x.bin")
    registerDialogPathInRustMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        complete = resolve
      })
    )
    const result = saveExport({
      filename: "x.bin",
      data: new Uint8Array([255]),
      mimeType: "application/octet-stream",
      shouldContinue: () => current,
    })
    await waitFor(() => expect(registerDialogPathInRustMock).toHaveBeenCalled())
    current = false
    complete()
    expect(await result).toEqual({ kind: "cancelled" })
    expect(fsWriteFileMock).not.toHaveBeenCalled()
  })

  it("derives the dialog filter from the extension when none given", async () => {
    saveDialogMock.mockResolvedValueOnce("/x/noext")
    await saveExport({ filename: "noext", data: "x", mimeType: "text/plain" })
    expect(saveDialogMock.mock.calls[0][0].filters[0].extensions[0]).toBe("txt")
  })

  it("honours an explicit filters override", async () => {
    saveDialogMock.mockResolvedValueOnce("/x/out.zip")
    await saveExport({
      filename: "out.zip",
      data: new Uint8Array(),
      mimeType: "application/zip",
      filters: [{ name: "Archive", extensions: ["zip", "gz"] }],
    })
    expect(saveDialogMock.mock.calls[0][0].filters).toEqual([
      { name: "Archive", extensions: ["zip", "gz"] },
    ])
  })

  it("maps a thrown error to an error outcome", async () => {
    saveDialogMock.mockRejectedValueOnce(new Error("dialog boom"))
    const res = await saveExport({ filename: "out.md", data: "x", mimeType: "text/markdown" })
    expect(res).toEqual({ kind: "error", message: "dialog boom" })
  })
})

describe("saveExport — Capacitor", () => {
  beforeEach(() => isCapacitorMock.mockReturnValue(true))

  it("writes base64 into Documents and returns the file uri", async () => {
    capWriteFileMock.mockResolvedValueOnce({ kind: "ok", value: { uri: "file:///docs/x.md" } })
    const res = await saveExport({ filename: "x.md", data: "hi", mimeType: "text/markdown" })
    expect(capWriteFileMock).toHaveBeenCalledWith({
      path: "cognia/exports/x.md",
      data: encodeBase64(new TextEncoder().encode("hi")),
      encoding: "base64",
      directory: "documents",
      recursive: true,
    })
    expect(res).toEqual({
      kind: "saved",
      platform: "mobile",
      location: "file:///docs/x.md",
      uri: "file:///docs/x.md",
      filename: "x.md",
      confirmation: "written",
    })
  })

  it("honours a custom mobileSubdir", async () => {
    capWriteFileMock.mockResolvedValueOnce({ kind: "ok", value: { uri: "u" } })
    await saveExport({
      filename: "b.bak",
      data: "x",
      mimeType: "application/octet-stream",
      mobileSubdir: "cognia/backups",
    })
    expect(capWriteFileMock.mock.calls[0][0].path).toBe("cognia/backups/b.bak")
  })

  it("reports an error instead of a phantom web download when the plugin is missing", async () => {
    capWriteFileMock.mockResolvedValueOnce({ kind: "unsupported" })
    const res = await saveExport({ filename: "x.md", data: "hi", mimeType: "text/markdown" })
    // An `<a download>` is a no-op in the mobile WebView; reporting it as
    // "saved" produced a success toast for a file that never existed.
    expect(downloadBlobMock).not.toHaveBeenCalled()
    expect(res).toEqual({ kind: "error", message: "native file system is unavailable" })
  })

  it("surfaces a plugin error", async () => {
    capWriteFileMock.mockResolvedValueOnce({ kind: "error", message: "disk full" })
    const res = await saveExport({ filename: "x.md", data: "hi", mimeType: "text/markdown" })
    expect(res).toEqual({ kind: "error", message: "disk full" })
  })

  it("takes the next free name instead of replacing an earlier export (N2)", async () => {
    // The phone has no save dialog, and the plugin overwrites: two
    // conversations with the same title used to leave only the second file.
    capListDirMock.mockResolvedValueOnce(dirEntries("季度报告.md", "季度报告 (2).MD", "other.md"))
    capWriteFileMock.mockResolvedValueOnce({ kind: "ok", value: { uri: "file:///docs/x" } })

    const res = await saveExport({ filename: "季度报告.md", data: "hi", mimeType: "text/markdown" })

    expect(capListDirMock).toHaveBeenCalledWith({ path: "cognia/exports", directory: "documents" })
    expect(capWriteFileMock.mock.calls[0][0].path).toBe("cognia/exports/季度报告 (3).md")
    expect(res).toMatchObject({ kind: "saved", filename: "季度报告 (3).md" })
  })

  it("creates the folder on the first export and keeps the requested name", async () => {
    capListDirMock
      .mockResolvedValueOnce({ kind: "error", message: "Folder does not exist." })
      .mockResolvedValueOnce(dirEntries())
    capWriteFileMock.mockResolvedValueOnce({ kind: "ok", value: { uri: "u" } })

    const res = await saveExport({ filename: "x.md", data: "hi", mimeType: "text/markdown" })

    expect(capMkdirMock).toHaveBeenCalledWith({
      path: "cognia/exports",
      directory: "documents",
      recursive: true,
    })
    expect(res).toMatchObject({ kind: "saved", filename: "x.md" })
  })

  it("refuses to save blind when the folder cannot be listed", async () => {
    capListDirMock.mockResolvedValue({ kind: "error", message: "permission denied" })
    // iOS creates intermediate directories without complaint on a folder that exists.
    capMkdirMock.mockResolvedValueOnce({ kind: "ok", value: null })

    const res = await saveExport({ filename: "x.md", data: "hi", mimeType: "text/markdown" })

    expect(capWriteFileMock).not.toHaveBeenCalled()
    expect(res).toEqual({
      kind: "error",
      message: "cannot list cognia/exports: permission denied",
    })
  })

  it("encodes binary blobs to base64", async () => {
    capWriteFileMock.mockResolvedValueOnce({ kind: "ok", value: { uri: "u" } })
    // jsdom Blob lacks arrayBuffer(); real Capacitor webview Blobs have it.
    const blob = {
      arrayBuffer: async () => new Uint8Array([65, 66, 67]).buffer,
    } as unknown as Blob
    await saveExport({ filename: "x.bin", data: blob, mimeType: "application/octet-stream" })
    expect(capWriteFileMock.mock.calls[0][0].data).toBe(encodeBase64(new Uint8Array([65, 66, 67])))
  })
})

describe("saveExport — web", () => {
  it("downloads a string as a Blob and reports the downloads location", async () => {
    const res = await saveExport({ filename: "x.md", data: "hi", mimeType: "text/markdown" })
    expect(downloadBlobMock).toHaveBeenCalledTimes(1)
    const [blobArg, nameArg] = downloadBlobMock.mock.calls[0]
    expect(blobArg).toBeInstanceOf(Blob)
    expect(nameArg).toBe("x.md")
    expect(res).toEqual({
      kind: "saved",
      platform: "web",
      location: "downloads",
      filename: "x.md",
      confirmation: "handed-off",
    })
  })

  it("passes a Blob through unchanged", async () => {
    const blob = new Blob(["data"])
    await saveExport({ filename: "x.bin", data: blob, mimeType: "application/octet-stream" })
    expect(downloadBlobMock.mock.calls[0][0]).toBe(blob)
  })
})

describe("saveExportStream — Capacitor chunked streaming", () => {
  beforeEach(() => isCapacitorMock.mockReturnValue(true))

  it("writes 3-byte aligned base64 chunks via writeFile + appendFile with byte-for-byte fidelity", async () => {
    const writtenChunks: Uint8Array[] = []
    capWriteFileMock.mockImplementationOnce(async (opts: { data: string }) => {
      writtenChunks.push(decodeBase64(opts.data))
      return { kind: "ok", value: { uri: "file:///docs/cognia/backups/b.cbk" } }
    })
    capAppendFileMock.mockImplementation(async (opts: { data: string }) => {
      writtenChunks.push(decodeBase64(opts.data))
      return { kind: "ok", value: null }
    })

    const original = Uint8Array.from({ length: 25 }, (_, i) => i + 65)
    const outcome = await saveExportStream({
      filename: "b.cbk",
      mimeType: "application/octet-stream",
      mobileSubdir: "cognia/backups",
      mobileChunkBytes: 10, // aligns down to 9 (multiple of 3)
      stream: (async function* () {
        yield original.subarray(0, 5)
        yield original.subarray(5, 19)
        yield original.subarray(19)
      })(),
    })

    expect(outcome).toEqual({
      kind: "saved",
      platform: "mobile",
      location: "file:///docs/cognia/backups/b.cbk",
      uri: "file:///docs/cognia/backups/b.cbk",
      filename: "b.cbk",
      sizeBytes: 25,
      confirmation: "written",
    })
    expect(capWriteFileMock).toHaveBeenCalledTimes(1)
    expect(capAppendFileMock).toHaveBeenCalledTimes(2)
    // Non-final chunks must be exact multiples of 3 bytes for base64 alignment.
    expect(writtenChunks.map((c) => c.byteLength)).toEqual([9, 9, 7])
    const reassembled = new Uint8Array(25)
    let offset = 0
    for (const part of writtenChunks) {
      reassembled.set(part, offset)
      offset += part.byteLength
    }
    expect(reassembled).toEqual(original)
  })

  it("deletes the partial file if appendFile fails or shouldContinue cancels mid-stream", async () => {
    capWriteFileMock.mockResolvedValueOnce({ kind: "ok", value: { uri: "file:///docs/partial" } })
    capAppendFileMock.mockResolvedValueOnce({ kind: "error", message: "ENOSPC" })

    const outcome = await saveExportStream({
      filename: "b.cbk",
      mimeType: "application/octet-stream",
      mobileSubdir: "cognia/backups",
      mobileChunkBytes: 6,
      stream: (async function* () {
        yield new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9])
      })(),
    })

    expect(outcome).toEqual({ kind: "error", message: "ENOSPC" })
    expect(capDeleteFileMock).toHaveBeenCalledWith({
      path: "cognia/backups/b.cbk",
      directory: "documents",
    })
  })

  it("reserves distinct filenames for concurrent mobile saves with the same name (F28)", async () => {
    const written = new Map<string, string>()
    capListDirMock.mockImplementation(async () => ({
      kind: "ok",
      value: [...written.keys()].map((p) => ({ name: p.split("/").pop()! })),
    }))
    capWriteFileMock.mockImplementation(async (opts: { path: string; data: string }) => {
      // Yield a tick so both saves are in flight concurrently before disk reflects either.
      await new Promise((r) => setTimeout(r, 10))
      written.set(opts.path, opts.data)
      return { kind: "ok", value: { uri: `file:///docs/${opts.path}` } }
    })

    const [first, second] = await Promise.all([
      saveExport({ filename: "chat.md", data: "first-payload", mimeType: "text/markdown" }),
      saveExport({ filename: "chat.md", data: "second-payload", mimeType: "text/markdown" }),
    ])

    expect(first.kind).toBe("saved")
    expect(second.kind).toBe("saved")
    if (first.kind === "saved" && second.kind === "saved") {
      expect(first.filename).not.toBe(second.filename)
      expect([first.filename, second.filename].sort()).toEqual(["chat (2).md", "chat.md"])
      expect(written.size).toBe(2)
    }
  })
})
