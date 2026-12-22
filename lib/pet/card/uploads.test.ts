/** @jest-environment jsdom */
import { readBlobAsArrayBuffer } from "@cognia/ocr/blob-utils"

import { PET_CARD_ATTACHMENT_CHUNK_BYTES as CHUNK, type PetCardAttachmentChunk } from "./protocol"
import { createPetCardUploads, type PetCardPreparation, type PetCardUploadedFile } from "./uploads"

const SIZE = CHUNK * 2 + 3
const source = new Uint8Array(SIZE).map((_, index) => index % 251)

const chunk = (index: number, uploadId = "u1"): PetCardAttachmentChunk => ({
  uploadId,
  name: "a.txt",
  mediaType: "text/plain",
  size: SIZE,
  index,
  bytes: source.slice(index * CHUNK, (index + 1) * CHUNK),
})

const small = (uploadId: string): PetCardAttachmentChunk => ({
  uploadId,
  name: `${uploadId}.txt`,
  mediaType: "text/plain",
  size: 1,
  index: 0,
  bytes: new Uint8Array(1),
})

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function setup() {
  const runs: {
    input: PetCardUploadedFile
    signal: AbortSignal
    progress: (fraction: number) => void
    finish: (result: PetCardPreparation<string>) => void
    fail: (error: unknown) => void
  }[] = []
  const onChange = jest.fn()
  const uploads = createPetCardUploads<string>({
    prepare: (input, signal, progress) =>
      new Promise((finish, fail) => runs.push({ input, signal, progress, finish, fail })),
    onChange,
  })
  return { uploads, runs, onChange }
}

describe("createPetCardUploads", () => {
  it("puts a file together from its chunks, adding a repeated one once", async () => {
    const { uploads, runs, onChange } = setup()
    expect(uploads.receive(chunk(0))).toEqual({ status: "receiving", received: 1 })
    expect(uploads.receive(chunk(0))).toEqual({ status: "receiving", received: 1 })
    // Past a gap: not taken, and the answer names the one it needs.
    expect(uploads.receive(chunk(2))).toEqual({ status: "receiving", received: 1 })
    expect(uploads.receive(chunk(1))).toEqual({ status: "receiving", received: 2 })
    expect(uploads.receive(chunk(2))).toEqual({ status: "preparing" })
    expect(uploads.receive(chunk(2))).toEqual({ status: "preparing" })

    expect(runs).toHaveLength(1)
    const { file } = runs[0]!.input
    expect([file.name, file.type, file.size]).toEqual(["a.txt", "text/plain", SIZE])
    const bytes = new Uint8Array(await readBlobAsArrayBuffer(file))
    expect(Buffer.from(bytes).equals(Buffer.from(source))).toBe(true)

    expect(uploads.collect(["u1"])).toEqual({ ok: false, error: "attachment-pending" })
    runs[0]!.finish({ ok: true, value: "prepared" })
    await flush()
    expect(onChange).toHaveBeenLastCalledWith("u1", { status: "ready" })
    expect(uploads.receive(chunk(2))).toEqual({ status: "ready" })
    expect(uploads.collect(["u1"])).toEqual({ ok: true, items: ["prepared"] })
  })

  it("does not know an upload it never started, or one a restart lost", () => {
    const { uploads } = setup()
    expect(uploads.receive(chunk(1))).toBeNull()
    uploads.receive(chunk(0))
    uploads.clear()
    expect(uploads.receive(chunk(1))).toBeNull()
    expect(uploads.collect(["u1"])).toEqual({ ok: false, error: "attachment-missing" })
  })

  it("reports progress in steps, and why the pipeline refused a file", async () => {
    const { uploads, runs, onChange } = setup()
    uploads.receive(small("a"))
    runs[0]!.progress(0.005)
    expect(onChange).not.toHaveBeenCalled()
    runs[0]!.progress(0.5)
    expect(onChange).toHaveBeenLastCalledWith("a", { status: "preparing", progress: 0.5 })
    runs[0]!.finish({ ok: false, reason: "empty" })
    uploads.receive(small("b"))
    runs[1]!.fail(new Error("broken"))
    await flush()
    expect(onChange).toHaveBeenCalledWith("a", { status: "rejected", reason: "empty" })
    expect(onChange).toHaveBeenCalledWith("b", { status: "rejected", reason: "parse-failed" })
    expect(uploads.collect(["a"])).toEqual({ ok: false, error: "attachment-rejected" })
  })

  it("stops preparing a discarded file and says nothing more about it", async () => {
    const { uploads, runs, onChange } = setup()
    uploads.receive(small("a"))
    uploads.discard("a")
    expect(runs[0]!.signal.aborted).toBe(true)
    runs[0]!.progress(1)
    runs[0]!.finish({ ok: true, value: "late" })
    await flush()
    expect(onChange).not.toHaveBeenCalled()
  })

  it("holds a bounded number of files, letting the oldest go", () => {
    const { uploads, runs } = setup()
    for (let index = 0; index < 13; index += 1) uploads.receive(small(`u${index}`))
    expect(runs[0]!.signal.aborted).toBe(true)
    expect(runs[1]!.signal.aborted).toBe(false)
  })
})
