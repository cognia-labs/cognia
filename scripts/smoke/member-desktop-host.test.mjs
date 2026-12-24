import assert from "node:assert/strict"
import test from "node:test"

import { byteReader, nextMessage, refusal } from "./member-desktop-host.mjs"

test("a message is read whole, however the socket framed it", async () => {
  const reader = byteReader()
  reader.push(Buffer.from([1, 2]))
  const first = reader.take(3)
  reader.push(Buffer.from([3, 4]))
  assert.deepEqual([...(await first)], [1, 2, 3])
  assert.deepEqual([...(await reader.take(1))], [4])
})

test("a closed socket ends the read that waits, and gives what had arrived", async () => {
  const reader = byteReader()
  reader.push(Buffer.from([7]))
  reader.end(new Error("the screen closed"))
  assert.deepEqual([...(await reader.take(1))], [7])
  await assert.rejects(reader.take(1), /the screen closed/)
})

test("a picture and the answer to an input come out of one stream", async () => {
  const reader = byteReader()
  const picture = Buffer.alloc(64)
  picture.write("CGFR", "latin1")
  picture.writeUInt32BE(3, 8)
  picture.writeUInt32BE(1280, 12)
  picture.writeUInt32BE(800, 16)
  Buffer.from("00112233445566778899aabbccddeeff", "hex").copy(picture, 40)
  const answer = Buffer.alloc(64)
  answer.write("CGIR", "latin1")
  answer.writeUInt32BE(7, 4)
  reader.push(Buffer.concat([picture, Buffer.from([1, 2, 3]), answer]))
  const { jpeg, ...frame } = await nextMessage(reader)
  assert.deepEqual([...jpeg], [1, 2, 3])
  assert.deepEqual(frame, {
    frameId: "00112233-4455-6677-8899-aabbccddeeff",
    width: 1280,
    height: 800,
  })
  assert.deepEqual(await nextMessage(reader), { receipt: { sequence: 7, status: "accepted" } })
  reader.push(Buffer.alloc(64))
  await assert.rejects(nextMessage(reader), /not a desktop stream/)
})

test("a refusal is read from where its document carries the code", () => {
  assert.equal(refusal({ status: 200, body: {} }), null)
  assert.equal(refusal({ status: 409, body: { code: "a" } }), "a")
  assert.equal(refusal({ status: 409, body: { details: { code: "b" } } }), "b")
  assert.equal(refusal({ status: 502, body: null }), "http_502")
})
