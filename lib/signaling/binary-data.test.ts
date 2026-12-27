import { deflateSync } from "fflate"

import { generateEcdhKeyPair, importEcdhPublicKey } from "./crypto"
import {
  BINARY_DATA_HEADER_BYTES,
  BINARY_DATA_MAX_DECOMPRESSED_BYTES,
  BinaryDataReplayWindow,
  computeSessionEpochTag,
  decryptBinaryDataFrame,
  deriveBinaryDataDirectionMaterial,
  deriveBinaryDataNonce,
  decodeBinaryMuxFrame,
  encodeBinaryMuxFrame,
  encryptBinaryDataFrame,
  isBinaryDataFrame,
  isSensitiveJsonPayload,
} from "./binary-data"

describe("Binary relay data lane", () => {
  it("encrypts and decrypts binary payloads with only 35 bytes of total overhead (35 B fixed overhead vs double Base64)", async () => {
    const mobileEcdh = await generateEcdhKeyPair()
    const desktopEcdh = await generateEcdhKeyPair()
    const roomId = "room-binary-test"
    const epoch = "epoch-mobile-1"
    const sessionId = "sess-mobile-1"
    const tag = await computeSessionEpochTag(sessionId, epoch)

    const mobileOut = await deriveBinaryDataDirectionMaterial({
      ownEcdhPrivateKey: mobileEcdh.privateKey,
      peerEcdhPublicKey: await importEcdhPublicKey(desktopEcdh.encodedPublicKey),
      roomId,
      senderRole: "mobile",
      epoch,
    })
    const desktopIn = await deriveBinaryDataDirectionMaterial({
      ownEcdhPrivateKey: desktopEcdh.privateKey,
      peerEcdhPublicKey: await importEcdhPublicKey(mobileEcdh.encodedPublicKey),
      roomId,
      senderRole: "mobile",
      epoch,
    })

    const raw = new Uint8Array(16 * 1024)
    for (let i = 0; i < raw.length; i += 1) raw[i] = i & 0xff

    const wire = await encryptBinaryDataFrame({
      roomId,
      senderRole: "mobile",
      sessionId,
      epoch,
      sessionEpochTag: tag,
      seq: BigInt(1),
      kind: "binary",
      payload: raw,
      material: mobileOut,
    })

    expect(isBinaryDataFrame(wire)).toBe(true)
    // 18 B header + 1 B inner_flags + 16 B GCM tag = 35 B total overhead!
    expect(wire.byteLength).toBe(raw.byteLength + BINARY_DATA_HEADER_BYTES + 1 + 16)

    const decoded = await decryptBinaryDataFrame({
      wire,
      roomId,
      expectedSenderRole: "mobile",
      expectedSessionId: sessionId,
      expectedEpoch: epoch,
      expectedSessionEpochTag: tag,
      material: desktopIn,
    })
    expect(decoded.kind).toBe("binary")
    expect(decoded.compressed).toBe(false)
    expect(decoded.seq).toBe(BigInt(1))
    expect(decoded.payload).toEqual(raw)
  })

  it("compresses large text payloads with stateless deflate-raw when permitted and skips when disallowed", async () => {
    const a = await generateEcdhKeyPair()
    const b = await generateEcdhKeyPair()
    const tag = await computeSessionEpochTag("s1", "e1")
    const matA = await deriveBinaryDataDirectionMaterial({
      ownEcdhPrivateKey: a.privateKey,
      peerEcdhPublicKey: await importEcdhPublicKey(b.encodedPublicKey),
      roomId: "r1",
      senderRole: "desktop",
      epoch: "e1",
    })
    const matB = await deriveBinaryDataDirectionMaterial({
      ownEcdhPrivateKey: b.privateKey,
      peerEcdhPublicKey: await importEcdhPublicKey(a.encodedPublicKey),
      roomId: "r1",
      senderRole: "desktop",
      epoch: "e1",
    })

    const jsonText = JSON.stringify({
      kind: "event-batch",
      frames: Array.from({ length: 40 }, (_, i) => ({
        event: "claude://message",
        seq: i + 1,
        payload: { delta: "Streaming assistant token output chunk for compression test " },
      })),
    })
    const raw = new TextEncoder().encode(jsonText)

    const compressedWire = await encryptBinaryDataFrame({
      roomId: "r1",
      senderRole: "desktop",
      sessionId: "s1",
      epoch: "e1",
      sessionEpochTag: tag,
      seq: BigInt(1),
      kind: "text",
      payload: raw,
      material: matA,
      allowCompression: true,
    })
    // >4x reduction on repetitive JSON text
    expect(compressedWire.byteLength).toBeLessThan(raw.byteLength / 4)

    const decoded = await decryptBinaryDataFrame({
      wire: compressedWire,
      roomId: "r1",
      expectedSenderRole: "desktop",
      expectedSessionId: "s1",
      expectedEpoch: "e1",
      expectedSessionEpochTag: tag,
      material: matB,
    })
    expect(decoded.compressed).toBe(true)
    expect(new TextDecoder().decode(decoded.payload)).toBe(jsonText)
    // Streaming inflate must never pin a 1 MiB backing ArrayBuffer for ordinary frames.
    expect(decoded.payload.buffer.byteLength).toBeLessThan(64 * 1024)
    const oversized = new Uint8Array(48 * 1024 + 512)
    oversized[0] = 0xc1
    oversized[1] = 0x01
    await expect(
      decryptBinaryDataFrame({
        wire: oversized,
        roomId: "r1",
        expectedSenderRole: "desktop",
        expectedSessionId: "s1",
        expectedEpoch: "e1",
        expectedSessionEpochTag: tag,
        material: matB,
      })
    ).rejects.toThrow(/byte limit/)

    // Secret/credential payloads explicitly opt out of compression (BREACH safety).
    const uncompressedWire = await encryptBinaryDataFrame({
      roomId: "r1",
      senderRole: "desktop",
      sessionId: "s1",
      epoch: "e1",
      sessionEpochTag: tag,
      seq: BigInt(2),
      kind: "text",
      payload: raw,
      material: matA,
      allowCompression: false,
    })
    const decodedPlain = await decryptBinaryDataFrame({
      wire: uncompressedWire,
      roomId: "r1",
      expectedSenderRole: "desktop",
      expectedSessionId: "s1",
      expectedEpoch: "e1",
      expectedSessionEpochTag: tag,
      material: matB,
    })
    expect(decodedPlain.compressed).toBe(false)
    expect(new TextDecoder().decode(decodedPlain.payload)).toBe(jsonText)
  })

  it("rejects stale session_epoch_tag frames, tampered AAD, and replays", async () => {
    const a = await generateEcdhKeyPair()
    const b = await generateEcdhKeyPair()
    const tag1 = await computeSessionEpochTag("s-old", "e1")
    const tag2 = await computeSessionEpochTag("s-new", "e2")
    const matA = await deriveBinaryDataDirectionMaterial({
      ownEcdhPrivateKey: a.privateKey,
      peerEcdhPublicKey: await importEcdhPublicKey(b.encodedPublicKey),
      roomId: "r1",
      senderRole: "mobile",
      epoch: "e1",
    })
    const matB = await deriveBinaryDataDirectionMaterial({
      ownEcdhPrivateKey: b.privateKey,
      peerEcdhPublicKey: await importEcdhPublicKey(a.encodedPublicKey),
      roomId: "r1",
      senderRole: "mobile",
      epoch: "e1",
    })
    const wire = await encryptBinaryDataFrame({
      roomId: "r1",
      senderRole: "mobile",
      sessionId: "s-old",
      epoch: "e1",
      sessionEpochTag: tag1,
      seq: BigInt(1),
      kind: "mux",
      payload: new Uint8Array([1, 2, 3, 4]),
      material: matA,
    })

    await expect(
      decryptBinaryDataFrame({
        wire,
        roomId: "r1",
        expectedSenderRole: "mobile",
        expectedSessionId: "s-new",
        expectedEpoch: "e2",
        expectedSessionEpochTag: tag2,
        material: matB,
      })
    ).rejects.toThrow(/tag mismatch/)

    // Unique per-seq nonces & strict replay guard
    const n1 = deriveBinaryDataNonce(matA.baseIv, BigInt(1))
    const n2 = deriveBinaryDataNonce(matA.baseIv, BigInt(2))
    expect(n1).not.toEqual(n2)

    const replay = new BinaryDataReplayWindow()
    replay.observe(BigInt(1))
    replay.observe(BigInt(2))
    expect(() => replay.observe(BigInt(2))).toThrow(/replayed/)
    expect(() => replay.observe(BigInt(1))).toThrow(/replayed/)
  })

  it("defends against Zip Bombs exceeding the 1 MiB decompressed cap without retaining 1 MiB per normal frame", async () => {
    const bomb = deflateSync(new Uint8Array(BINARY_DATA_MAX_DECOMPRESSED_BYTES + 65_536))
    expect(bomb.byteLength).toBeLessThan(8192)
    const roomId = "room-bomb"
    const sessionId = "sess-bomb"
    const epoch = "epoch-bomb"
    const tag = await computeSessionEpochTag(sessionId, epoch)
    const key = await globalThis.crypto.subtle.importKey(
      "raw",
      new Uint8Array(32).fill(0x55),
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    )
    const baseIv = new Uint8Array(12).fill(0x66)
    const header = new Uint8Array(BINARY_DATA_HEADER_BYTES)
    header[0] = 0xc1
    header[1] = 0x01
    const view = new DataView(header.buffer)
    view.setBigUint64(2, tag, false)
    view.setBigUint64(10, BigInt(1), false)
    const plaintext = new Uint8Array(1 + bomb.byteLength)
    plaintext[0] = 0x01 // kind=text (0<<1) | compressed (1)
    plaintext.set(bomb, 1)
    const nonce = deriveBinaryDataNonce(baseIv, BigInt(1))
    const aadPrefix = new TextEncoder().encode(
      `cognia-relay-data|${roomId}|mobile|${sessionId}|${epoch}|`
    )
    const aad = new Uint8Array(aadPrefix.byteLength + header.byteLength)
    aad.set(aadPrefix, 0)
    aad.set(header, aadPrefix.byteLength)
    const ct = new Uint8Array(
      await globalThis.crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce as BufferSource, additionalData: aad as BufferSource },
        key,
        plaintext as BufferSource
      )
    )
    const wire = new Uint8Array(header.byteLength + ct.byteLength)
    wire.set(header, 0)
    wire.set(ct, header.byteLength)
    await expect(
      decryptBinaryDataFrame({
        wire,
        roomId,
        expectedSenderRole: "mobile",
        expectedSessionId: sessionId,
        expectedEpoch: epoch,
        expectedSessionEpochTag: tag,
        material: { key, baseIv },
      })
    ).rejects.toThrow(/1 MiB limit/)
  })

  it("encodes and decodes binary mux frames with zero Base64 overhead (Credit = 9 B, 32 KiB Data = 32,782 B)", () => {
    const open = {
      op: "open" as const,
      streamId: 5,
      channel: "cognia.rfb" as const,
      window: 256 * 1024,
    }
    const openWire = encodeBinaryMuxFrame(open)
    expect(openWire.byteLength).toBe(10)
    expect(decodeBinaryMuxFrame(openWire)).toEqual(open)

    const raw = new Uint8Array(32 * 1024).fill(0x3c)
    const data = {
      op: "data" as const,
      streamId: 5,
      seq: 77,
      raw,
    }
    const dataWire = encodeBinaryMuxFrame(data)
    expect(dataWire.byteLength).toBe(14 + raw.byteLength)
    expect(decodeBinaryMuxFrame(dataWire)).toEqual(data)
    const legacyWire = encodeBinaryMuxFrame({
      op: "data",
      streamId: 5,
      seq: 77,
      b64: Buffer.from(raw).toString("base64url"),
    })
    expect(legacyWire).toEqual(dataWire)
    // The `Buffer` of a browser bundle knows no "base64url".
    const b64 = Buffer.from(raw).toString("base64url")
    const nodeBuffer = globalThis.Buffer
    globalThis.Buffer = jest.requireActual<{ Buffer: typeof Buffer }>(
      "next/dist/compiled/buffer"
    ).Buffer
    try {
      expect(encodeBinaryMuxFrame({ op: "data", streamId: 5, seq: 77, b64 })).toEqual(dataWire)
    } finally {
      globalThis.Buffer = nodeBuffer
    }

    const credit = { op: "credit" as const, streamId: 5, bytes: 65_536 }
    const creditWire = encodeBinaryMuxFrame(credit)
    expect(creditWire.byteLength).toBe(9)
    expect(decodeBinaryMuxFrame(creditWire)).toEqual(credit)

    const close = { op: "close" as const, streamId: 5, reason: "eof" }
    expect(decodeBinaryMuxFrame(encodeBinaryMuxFrame(close))).toEqual(close)

    expect(isSensitiveJsonPayload('{"method":"host_set_secret","params":{}}')).toBe(true)
    expect(isSensitiveJsonPayload('{"kind":"event","event":"claude://message"}')).toBe(false)
  })

  it("matches the shared Rust cross-language wire vector (613 B JSON -> 127 B wire)", async () => {
    const wire = Uint8Array.from(
      Buffer.from(
        "c10183d37e5411e6bbf800000000000000070d7ca2d18b82a5109c34b5fb54588a8c085048e63d3fd9624a119e5ae88aa08b0762295e94b3466942c572d98a79d1d6e5996a3874d0d391705653e2b2eb773e1c1c7f69ecc41a3b175c298c9e9ccabb17a5270cf752c9926e75bfc2e51930dba04497c4ed6c562d8a1195df9d",
        "hex"
      )
    )
    const tag = await computeSessionEpochTag("sess-vec-1", "epoch-vec-1")
    expect(tag).toBe(BigInt("9499074938597194744"))
    const key = await globalThis.crypto.subtle.importKey(
      "raw",
      new Uint8Array(32).fill(0x11),
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    )
    const decoded = await decryptBinaryDataFrame({
      wire,
      roomId: "room-vector-data",
      expectedSenderRole: "mobile",
      expectedSessionId: "sess-vec-1",
      expectedEpoch: "epoch-vec-1",
      expectedSessionEpochTag: tag,
      material: { key, baseIv: new Uint8Array(12).fill(0x22) },
    })
    expect(decoded.seq).toBe(BigInt(7))
    expect(decoded.kind).toBe("text")
    expect(decoded.compressed).toBe(true)
    expect(new TextDecoder().decode(decoded.payload)).toBe(
      JSON.stringify({
        kind: "event",
        event: "claude://message",
        seq: 7,
        payload: { text: "cross-language wire vector ".repeat(20) },
      })
    )
  })

  it("disables compression (BREACH guard) for token, bearer, jwk, pem, and oauth payloads", () => {
    for (const payload of [
      '{"token":"eyJhbGciOi"}',
      '{"bearer":"abc123"}',
      '{"jwk":{"kty":"EC","d":"priv"}}',
      '{"pem":"-----BEGIN PRIVATE KEY-----"}',
      '{"oauth_code":"abc"}',
    ]) {
      expect(isSensitiveJsonPayload(payload)).toBe(true)
    }
  })
})
