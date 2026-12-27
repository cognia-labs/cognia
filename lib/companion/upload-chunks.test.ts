/** @jest-environment node */
import { SMALL_UPLOAD_CHUNK_BYTES, sendUploadChunks } from "./upload-chunks"

const KIB = 1024
const file = (size: number) => Uint8Array.from({ length: size }, (_, index) => index % 251)

/** A Host that appends in order, as `appendAttachmentChunk` does. */
function host() {
  let held = new Uint8Array(0)
  const sizes: number[] = []
  return {
    sizes,
    held: () => held,
    send: async (offset: number, chunk: Uint8Array) => {
      sizes.push(chunk.byteLength)
      if (offset + chunk.byteLength > held.byteLength) {
        if (offset !== held.byteLength) throw new Error("attachment_offset_mismatch")
        held = Uint8Array.from([...held, ...chunk])
      }
      return { receivedBytes: held.byteLength }
    },
  }
}

describe("sendUploadChunks (P06)", () => {
  it("sends the file in the chunks the Host asked for, one at a time", async () => {
    const target = host()
    let inflight = 0
    let most = 0
    const confirmed: number[] = []
    await sendUploadChunks({
      bytes: file(10),
      offset: 0,
      chunkSize: 4,
      send: async (offset, chunk) => {
        most = Math.max(most, ++inflight)
        await Promise.resolve()
        const answer = await target.send(offset, chunk)
        inflight--
        return answer
      },
      onConfirmed: (offset) => confirmed.push(offset),
    })
    expect(target.held()).toEqual(file(10))
    expect(confirmed).toEqual([4, 8, 10])
    expect(most).toBe(1)
  })

  it.each([
    ["the Host refuses its size", { code: "payload_too_large" }],
    ["a proxy refuses its size", { code: "http_413" }],
    ["it does not get through in time", { code: "timeout" }],
    ["the peer lane gives up on it", new Error("TransportRtc: RPC 'x' timed out")],
  ])("goes on with small chunks when %s", async (_what, error) => {
    const target = host()
    const bytes = file(100 * KIB)
    await sendUploadChunks({
      bytes,
      offset: 0,
      chunkSize: 256 * KIB,
      send: async (offset, chunk) => {
        if (chunk.byteLength > 64 * KIB) throw error
        return target.send(offset, chunk)
      },
    })
    expect(target.held()).toEqual(bytes)
    expect(Math.max(...target.sizes)).toBe(SMALL_UPLOAD_CHUNK_BYTES)
  })

  it("does not write a chunk twice that arrived although its answer was lost", async () => {
    const target = host()
    const bytes = file(200 * KIB)
    let lost = false
    const confirmed: number[] = []
    await sendUploadChunks({
      bytes,
      offset: 0,
      chunkSize: 128 * KIB,
      send: async (offset, chunk) => {
        const answer = await target.send(offset, chunk)
        if (!lost) {
          lost = true
          throw { code: "timeout" }
        }
        return answer
      },
      onConfirmed: (offset) => confirmed.push(offset),
    })
    expect(target.held()).toEqual(bytes)
    expect(confirmed[0]).toBe(128 * KIB)
  })

  it("passes on every other failure, and a small chunk's own timeout", async () => {
    const refused = { code: "attachment_not_found" }
    await expect(
      sendUploadChunks({
        bytes: file(8),
        offset: 0,
        chunkSize: 256 * KIB,
        send: async () => Promise.reject(refused),
      })
    ).rejects.toBe(refused)
    const send = jest.fn(async () => Promise.reject({ code: "timeout" }))
    await expect(
      sendUploadChunks({ bytes: file(8), offset: 0, chunkSize: SMALL_UPLOAD_CHUNK_BYTES, send })
    ).rejects.toEqual({ code: "timeout" })
    expect(send).toHaveBeenCalledTimes(1)
  })

  it("resumes at the Host's write head and stops when told to", async () => {
    const send = jest.fn(async (offset: number, chunk: Uint8Array) => ({
      receivedBytes: offset + chunk.byteLength,
    }))
    await sendUploadChunks({ bytes: file(10), offset: 8, chunkSize: 0, send })
    expect(send.mock.calls.map(([offset]) => offset)).toEqual([8])
    await sendUploadChunks({ bytes: file(10), offset: 99, chunkSize: 4, send })
    expect(send).toHaveBeenCalledTimes(1)
    await expect(
      sendUploadChunks({
        bytes: file(10),
        offset: 0,
        chunkSize: 4,
        send,
        throwIfAborted: () => {
          throw new Error("cancelled")
        },
      })
    ).rejects.toThrow("cancelled")
    expect(send).toHaveBeenCalledTimes(1)
  })
})
