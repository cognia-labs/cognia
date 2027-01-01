/**
 * @jest-environment jsdom
 */
import { save } from "@tauri-apps/plugin-dialog"
import { deleteFile, writeFile } from "@/lib/capacitor/filesystem"
import { share } from "@/lib/capacitor/share"
import { downloadBlob, getWindowSaveFilePicker } from "@/lib/files/download"
import { writeBackupStreamFile } from "@/lib/files/file-bridge"
import { isCapacitor, isTauri } from "@/lib/platform/detect"
import {
  downloadShareBlob,
  readShareFileChunks,
  ShareFileIntegrityError,
  type DownloadShareBlobInput,
} from "./blobs"
import { saveHeldFile, saveShareFile } from "./save-file"

jest.mock("@/lib/platform/detect", () => ({ isTauri: jest.fn(), isCapacitor: jest.fn() }))
jest.mock("@tauri-apps/plugin-dialog", () => ({ save: jest.fn() }))
jest.mock("@/lib/files/file-bridge", () => ({ writeBackupStreamFile: jest.fn() }))
jest.mock("@/lib/files/allowed-roots-sync", () => ({}))
jest.mock("@/lib/files/download", () => ({
  ...jest.requireActual("@/lib/files/download"),
  getWindowSaveFilePicker: jest.fn(),
  downloadBlob: jest.fn(),
}))
jest.mock("@/lib/capacitor/share", () => ({ share: jest.fn() }))
jest.mock("@/lib/capacitor/filesystem", () => ({
  mkdir: async () => ({ kind: "ok" }),
  listDir: async () => ({ kind: "ok", value: [] }),
  writeFile: jest.fn(async () => ({ kind: "ok", value: { uri: "file:///cache/archive.zip" } })),
  appendFile: async () => ({ kind: "ok" }),
  deleteFile: jest.fn(async () => ({ kind: "ok" })),
}))
jest.mock("./blobs", () => ({
  ...jest.requireActual("./blobs"),
  readShareFileChunks: jest.fn(),
  downloadShareBlob: jest.fn(),
}))

const file: DownloadShareBlobInput = {
  baseUrl: "https://share.example",
  code: "Code12345678",
  readTicket: "1.sig",
  material: new Uint8Array(32),
  fetchImpl: jest.fn(),
  entry: {
    name: "archive.zip",
    path: "/archive.zip",
    mime: "application/zip",
    size: 2,
    chunkCount: 1,
    chunkSize: 4194304,
    ivPrefix: "AAAAAAAAAAA=",
    blobId: "x".repeat(22),
    sha256: "0".repeat(64),
  },
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(isTauri).mockReturnValue(false)
  jest.mocked(isCapacitor).mockReturnValue(false)
  jest.mocked(getWindowSaveFilePicker).mockReturnValue(null)
  jest.mocked(readShareFileChunks).mockImplementation(async function* () {
    yield Uint8Array.of(8, 9)
  })
})

it("opens the save picker on click and only publishes after verification", async () => {
  const order: string[] = []
  const writable = {
    write: jest.fn(async () => {
      order.push("write")
    }),
    close: jest.fn(async () => {
      order.push("close")
    }),
  }
  const picker = jest.fn(async () => ({ createWritable: async () => writable }))
  jest.mocked(getWindowSaveFilePicker).mockReturnValue(picker)
  jest.mocked(readShareFileChunks).mockImplementation(async function* () {
    yield Uint8Array.of(8)
    yield Uint8Array.of(9)
    order.push("verified")
  })
  const result = saveShareFile(file)
  expect(picker).toHaveBeenCalledWith({ suggestedName: "archive.zip" })
  expect(readShareFileChunks).not.toHaveBeenCalled()
  await expect(result).resolves.toEqual({ kind: "saved" })
  expect(order).toEqual(["write", "write", "verified", "close"])
  expect(downloadShareBlob).not.toHaveBeenCalled()
})

it("aborts a picker write if the page leaves during the last chunk", async () => {
  const controller = new AbortController()
  const writable = {
    write: async () => controller.abort(),
    abort: jest.fn(async () => undefined),
    close: jest.fn(),
  }
  jest
    .mocked(getWindowSaveFilePicker)
    .mockReturnValue(async () => ({ createWritable: async () => writable }))
  await expect(saveShareFile({ ...file, signal: controller.signal })).rejects.toMatchObject({
    name: "AbortError",
  })
  expect(writable.abort).toHaveBeenCalledTimes(1)
  expect(writable.close).not.toHaveBeenCalled()
})

it("falls back to a verified Blob for browsers without a picker", async () => {
  const blob = new Blob(["ok"])
  jest.mocked(downloadShareBlob).mockResolvedValue(blob)
  jest.mocked(downloadBlob).mockResolvedValue({ kind: "downloaded" })
  await expect(saveShareFile(file)).resolves.toEqual({ kind: "downloaded" })
  expect(downloadBlob).toHaveBeenCalledWith(blob, file.entry.name)
})

it("uses the desktop staged writer with the path chosen by the user", async () => {
  jest.mocked(isTauri).mockReturnValue(true)
  jest.mocked(save).mockResolvedValue("/picked/file.zip")
  await expect(saveShareFile(file)).resolves.toEqual({ kind: "saved" })
  expect(writeBackupStreamFile).toHaveBeenCalledWith(
    "/picked/file.zip",
    expect.anything(),
    expect.any(Function)
  )
  expect(downloadShareBlob).not.toHaveBeenCalled()
  jest.mocked(save).mockResolvedValue(null)
  await expect(saveShareFile(file)).resolves.toEqual({ kind: "cancelled" })
  expect(writeBackupStreamFile).toHaveBeenCalledTimes(1)
})

it("hands only verified cache files to the mobile share sheet and removes cancelled ones", async () => {
  jest.mocked(isCapacitor).mockReturnValue(true)
  jest.mocked(share).mockResolvedValue({ kind: "cancelled" })
  await expect(saveShareFile(file)).resolves.toEqual({ kind: "cancelled" })
  expect(writeFile).toHaveBeenCalledWith(expect.objectContaining({ directory: "cache" }))
  expect(share).toHaveBeenCalledWith(
    expect.objectContaining({ files: ["file:///cache/archive.zip"] })
  )
  expect(deleteFile).toHaveBeenCalledWith({ path: "share/archive.zip", directory: "cache" })
  expect(downloadShareBlob).not.toHaveBeenCalled()
})

it("removes a partial mobile write and preserves the integrity failure", async () => {
  jest.mocked(isCapacitor).mockReturnValue(true)
  const error = new ShareFileIntegrityError(file.entry.path)
  jest.mocked(readShareFileChunks).mockImplementation(async function* () {
    yield new Uint8Array(192 * 1024)
    throw error
  })
  await expect(saveShareFile(file)).rejects.toBe(error)
  expect(deleteFile).toHaveBeenCalledTimes(1)
  expect(share).not.toHaveBeenCalled()
})

it("calls a disk that refused the file an outcome and a share that failed an error (S08)", async () => {
  const writable = (write: () => Promise<void>) => ({
    write,
    abort: jest.fn(async () => undefined),
    close: jest.fn(async () => undefined),
  })
  const full = writable(async () => {
    throw new DOMException("no space left", "QuotaExceededError")
  })
  jest
    .mocked(getWindowSaveFilePicker)
    .mockReturnValue(async () => ({ createWritable: async () => full }))
  await expect(saveShareFile(file)).resolves.toEqual({ kind: "error", message: "no space left" })
  expect(full.abort).toHaveBeenCalledTimes(1)

  const error = new ShareFileIntegrityError(file.entry.path)
  jest.mocked(readShareFileChunks).mockImplementation(async function* () {
    yield Uint8Array.of(1)
    throw error
  })
  const fine = writable(async () => undefined)
  jest
    .mocked(getWindowSaveFilePicker)
    .mockReturnValue(async () => ({ createWritable: async () => fine }))
  await expect(saveShareFile(file)).rejects.toBe(error)
  expect(fine.close).not.toHaveBeenCalled()
})

it("saves a file the page holds without reading the share (S08)", async () => {
  jest.mocked(downloadBlob).mockResolvedValue({ kind: "downloaded" })
  const blob = new Blob(["held"])
  await expect(saveHeldFile(blob, "a/b.txt")).resolves.toEqual({ kind: "downloaded" })
  expect(downloadBlob).toHaveBeenCalledWith(blob, expect.not.stringContaining("/"))

  jest.mocked(isTauri).mockReturnValue(true)
  jest.mocked(save).mockResolvedValue("/picked/b.txt")
  const written: number[] = []
  jest.mocked(writeBackupStreamFile).mockImplementationOnce(async (_path, chunks) => {
    for await (const chunk of chunks) written.push(...chunk)
    return written.length
  })
  const bytes = {
    size: 3,
    slice: () => ({ arrayBuffer: async () => Uint8Array.of(1, 2, 3).buffer }),
  }
  await expect(saveHeldFile(bytes as unknown as Blob, "b.txt")).resolves.toEqual({ kind: "saved" })
  expect(written).toEqual([1, 2, 3])
  jest.mocked(writeBackupStreamFile).mockRejectedValueOnce(new Error("disk full"))
  await expect(saveHeldFile(bytes as unknown as Blob, "b.txt")).resolves.toEqual({
    kind: "error",
    message: "disk full",
  })
  expect(readShareFileChunks).not.toHaveBeenCalled()
  expect(downloadShareBlob).not.toHaveBeenCalled()
})
