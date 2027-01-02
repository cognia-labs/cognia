// SIGNALING_SMOKE_URL=ws://127.0.0.1:18791/signaling pnpm exec tsx scripts/smoke/signaling-client.ts
import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { test } from "node:test"
import { SignalingClient, type SignalingClientOptions } from "@/lib/signaling/client"
import { buildRoomDescriptor, generateSigningKeyPair } from "@/lib/signaling/crypto"
import type { DataBody, Envelope, HelloBody } from "@/lib/signaling/types"
import { RtcChunkReassembler, encodeRtcLogicalMessage } from "@/lib/tauri/datachannel-framing"
import { TransportRtc, type RtcMessage } from "@/lib/tauri/transport-rtc"

const url = new URL(process.env.SIGNALING_SMOKE_URL ?? "ws://127.0.0.1:18791/signaling")
assert(/^ws:\/\/127\.0\.0\.1:\d+\/signaling$/.test(url.href), "loopback signaling URL required")
const payload = "測試🚲" + '"'.repeat(16_000)

for (const binary of [true, false]) {
  test(binary ? "mutual binary relay" : "JSON fallback for a peer without binary", async (t) => {
    const [desktop, mobile] = await Promise.all([
      generateSigningKeyPair(),
      generateSigningKeyPair(),
    ])
    const descriptor = await buildRoomDescriptor({
      desktopSigningKey: desktop.encodedPublicKey,
      mobileSigningKey: mobile.encodedPublicKey,
      roomNonce: randomBytes(16).toString("base64url"),
      notAfter: Date.now() + 60_000,
    })
    const failed = Promise.withResolvers<never>()
    const acknowledged = Promise.withResolvers<void>()
    const responseId = crypto.randomUUID()
    const deadline = setTimeout(() => failed.reject(new Error("relay smoke timed out")), 20_000)
    const sent = { desktop: { json: 0, binary: 0 }, mobile: { json: 0, binary: 0 } }
    const closed: Promise<CloseEvent>[] = []
    const createClient = (opts: SignalingClientOptions) => {
      const client = new SignalingClient({
        ...opts,
        webSocketFactory: (target) => {
          const socket = new WebSocket(target)
          closed.push(
            new Promise((resolve) => socket.addEventListener("close", resolve, { once: true }))
          )
          const send = socket.send.bind(socket)
          socket.send = (data) => {
            if (typeof data !== "string") sent[opts.role].binary++
            else {
              const frame = JSON.parse(data)
              if (frame.lane === "data") {
                assert.equal(frame.frameSeq, JSON.parse(frame.payload).seq)
                sent[opts.role].json++
              } else assert.equal(frame.frameSeq, undefined)
            }
            send(data)
          }
          return socket
        },
      })
      client.on("error", ({ code }) => failed.reject(new Error(`signaling error: ${code}`)))
      return client
    }
    const peer = createClient({
      url: url.href,
      descriptor,
      role: "desktop",
      signingPrivateKey: desktop.privateKey,
    })
    const transport = new TransportRtc({
      signalingUrl: url.href,
      rendezvousId: descriptor.roomId,
      signalingRoomDescriptor: descriptor,
      signalingPrivateKey: mobile.privateKey,
      signalingClientFactory: createClient,
      deviceId: "synthetic",
      p2p: false,
      persistEventCursor: false,
      peerWaitTimeoutMs: 10_000,
    })
    const reassembler = new RtcChunkReassembler()
    const respond = async (envelope: Envelope) => {
      if (envelope.kind === "hello") {
        assert(peer.isBinaryDataLaneReady(), "desktop subscription lacks binary support")
        assert((envelope.body as HelloBody).relayBinaryData, "mobile did not negotiate binary")
        await peer.send("hello", {
          deviceId: "synthetic-peer",
          relay: true,
          ...(binary && { relayBinaryData: true }),
        } satisfies HelloBody)
        return
      }
      if (envelope.kind !== "data") return
      const { text } = envelope.body as DataBody
      assert.equal(typeof text, "string")
      const frame = reassembler.accept(text!)
      if (frame.kind === "partial") return
      if (frame.kind === "ack") {
        assert.equal(frame.messageId, responseId)
        acknowledged.resolve()
        return
      }
      assert.equal(frame.kind, "message")
      const request = JSON.parse(reassembler.decode(frame)) as RtcMessage
      if (!request.method) return
      assert.equal(request.method, "smoke.echo")
      assert(request.params?.text === payload, "echo request mismatch")
      const response = JSON.stringify({ id: request.id, ok: true, result: request.params.text })
      for (const part of encodeRtcLogicalMessage(
        response,
        responseId,
        binary ? "raw" : "relay-json"
      )) {
        if (binary) await peer.sendBinaryData("text", new TextEncoder().encode(part))
        else await peer.send("data", { text: part })
      }
    }
    peer.on("envelope", ({ envelope }) => void respond(envelope).catch(failed.reject))
    try {
      peer.connect()
      await Promise.race([transport.connect(), failed.promise])
      const reply = await Promise.race([
        transport.call<string>(
          "smoke.echo",
          { text: payload },
          { deadlineAt: Date.now() + 10_000 }
        ),
        failed.promise,
      ])
      assert(reply === payload, "echo response mismatch")
      if (!binary) await Promise.race([acknowledged.promise, failed.promise])
      for (const counts of Object.values(sent)) {
        assert(counts[binary ? "binary" : "json"] > 0)
        assert.equal(counts[binary ? "json" : "binary"], 0)
      }
      transport.close()
      peer.close()
      const events = await Promise.race([Promise.all(closed), failed.promise])
      assert.equal(events.length, 2)
      const closeCodes = events.map(({ code }) => code)
      t.diagnostic(JSON.stringify({ sent, bytes: Buffer.byteLength(reply), closeCodes }))
      assert(
        events.every(({ wasClean }) => wasClean),
        "unclean socket shutdown"
      )
    } finally {
      clearTimeout(deadline)
      transport.close()
      peer.close()
    }
  })
}
