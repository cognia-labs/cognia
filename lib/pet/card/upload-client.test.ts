/** @jest-environment jsdom */
import { PetCardBridgeError } from "./bridge"
import {
  PET_CARD_ATTACHMENT_CHUNK_BYTES as CHUNK,
  type PetCardAttachmentChunk,
  type PetCardAttachmentState,
} from "./protocol"
import { uploadPetCardAttachment } from "./upload-client"
import { createPetCardUploads } from "./uploads"

const SIZE = CHUNK * 2 + 3
const file = new File([new Uint8Array(SIZE)], "a.bin", { type: "application/pdf" })

function run(answer: (chunk: PetCardAttachmentChunk, call: number) => PetCardAttachmentState) {
  const indexes: number[] = []
  const progress: number[] = []
  const abort = new AbortController()
  const request = jest.fn(async (_kind: string, body: PetCardAttachmentChunk) => {
    indexes.push(body.index)
    return { state: answer(body, indexes.length) }
  })
  const done = uploadPetCardAttachment({
    request: request as never,
    conversationId: "c1",
    uploadId: "u1",
    file,
    signal: abort.signal,
    onProgress: (fraction) => progress.push(fraction),
  })
  return { done, indexes, progress, abort }
}

/** The main window's real store on the other end. */
const mainWindow = () =>
  createPetCardUploads<File>({
    prepare: async ({ file: whole }) => ({ ok: true, value: whole }),
    onChange: () => {},
  })

describe("uploadPetCardAttachment", () => {
  it("sends each chunk in order until the main window has the file", async () => {
    const uploads = mainWindow()
    const { done, indexes, progress } = run((chunk) => uploads.receive(chunk)!)
    await expect(done).resolves.toEqual({ status: "preparing" })
    expect(indexes).toEqual([0, 1, 2])
    expect(progress).toEqual([1 / 3, 2 / 3])
  })

  it("asks again after a lost answer without adding the chunk twice", async () => {
    const uploads = mainWindow()
    const { done, indexes } = run((chunk, call) => {
      const state = uploads.receive(chunk)!
      if (call === 2) throw new PetCardBridgeError("timeout")
      return state
    })
    await done
    expect(indexes).toEqual([0, 1, 1, 2])
    const collected = uploads.collect(["u1"])
    expect(collected.ok && collected.items[0]!.size).toBe(SIZE)
  })

  it("starts over when the main window restarted in the middle", async () => {
    let uploads = mainWindow()
    const { done, indexes } = run((chunk, call) => {
      if (call === 2) uploads = mainWindow()
      const state = uploads.receive(chunk)
      if (!state) throw new PetCardBridgeError("attachment-missing")
      return state
    })
    await expect(done).resolves.toEqual({ status: "preparing" })
    expect(indexes).toEqual([0, 1, 0, 1, 2])
  })

  it("gives up on a main window that never answers, keeps losing it, or never advances", async () => {
    const silent = run(() => {
      throw new PetCardBridgeError("timeout")
    })
    await expect(silent.done).rejects.toMatchObject({ code: "timeout" })
    expect(silent.indexes).toHaveLength(3)

    const forgetful = run(() => {
      throw new PetCardBridgeError("attachment-missing")
    })
    await expect(forgetful.done).rejects.toMatchObject({ code: "attachment-missing" })

    const stuck = run(() => ({ status: "receiving", received: 0 }))
    await expect(stuck.done).rejects.toThrow("did not take the file")

    await expect(run(() => ({ status: "gone" }) as never).done).rejects.toThrow("malformed")
  })

  it("stops when the file is removed", async () => {
    const upload = run((chunk) => {
      upload.abort.abort()
      return { status: "receiving", received: chunk.index + 1 }
    })
    await expect(upload.done).rejects.toMatchObject({ name: "AbortError" })
    expect(upload.indexes).toEqual([0])
  })
})
