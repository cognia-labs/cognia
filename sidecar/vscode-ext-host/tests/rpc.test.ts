// Sidecar tests use Node's built-in --test runner (see package.json).
// Run via `pnpm sidecar:test` once the sidecar TypeScript is compiled
// into `dist/`. These tests exercise the RPC framing without spawning
// a real child process.

import { test } from "node:test"
import assert from "node:assert/strict"
import { Readable, Writable } from "node:stream"

// We dynamically require dist/ output; the test runner expects
// `pnpm --filter=@cognia/vscode-ext-host build` to have produced it.
const { RpcConnection, RpcResponseError, ErrorCode } = await import("../dist/rpc.js")

function makeStreams() {
  const incoming = new Readable({ read() {} })
  const outgoingChunks: any[] = []
  const outgoing = new Writable({
    write(chunk: any, _encoding: any, callback: any) {
      outgoingChunks.push(chunk.toString("utf-8"))
      callback()
    },
  })
  return { incoming, outgoing, outgoingChunks }
}

function readFrames(chunks: any) {
  const all = chunks.join("")
  return all
    .split("\n")
    .filter((line: any) => line.length > 0)
    .map((line: any) => JSON.parse(line))
}

test("RpcConnection dispatches request to a registered handler", async () => {
  const { incoming, outgoing, outgoingChunks } = makeStreams()
  const conn = new RpcConnection(incoming, outgoing)
  conn.onRequest("echo", async (params: any) => params)
  incoming.push(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "echo", params: { x: 7 } }) + "\n")
  await new Promise((r: any) => setTimeout(r, 10))
  const frames = readFrames(outgoingChunks)
  assert.deepEqual(frames[0], { jsonrpc: "2.0", id: 1, result: { x: 7 } })
  conn.close()
})

test("RpcConnection emits MethodNotFound for unknown methods", async () => {
  const { incoming, outgoing, outgoingChunks } = makeStreams()
  const conn = new RpcConnection(incoming, outgoing)
  incoming.push(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "unknown" }) + "\n")
  await new Promise((r: any) => setTimeout(r, 10))
  const frames = readFrames(outgoingChunks)
  assert.equal(frames[0].error.code, ErrorCode.MethodNotFound)
  conn.close()
})

test("RpcConnection sends requests and resolves on matching response", async () => {
  const { incoming, outgoing, outgoingChunks } = makeStreams()
  const conn = new RpcConnection(incoming, outgoing)
  const requestPromise = conn.sendRequest("ping", { hi: true })
  await new Promise((r: any) => setTimeout(r, 10))
  const frames = readFrames(outgoingChunks)
  const id = frames[0].id
  incoming.push(JSON.stringify({ jsonrpc: "2.0", id, result: "pong" }) + "\n")
  const result = await requestPromise
  assert.equal(result, "pong")
  conn.close()
})

test("Notifications dispatch to registered handlers", async () => {
  const { incoming, outgoing } = makeStreams()
  const conn = new RpcConnection(incoming, outgoing)
  let received
  conn.onNotification("hello", (params: any) => {
    received = params
  })
  incoming.push(JSON.stringify({ jsonrpc: "2.0", method: "hello", params: { hi: 1 } }) + "\n")
  await new Promise((r: any) => setTimeout(r, 10))
  assert.deepEqual(received, { hi: 1 })
  conn.close()
})

test("a frame that is too large is refused where it is written", async () => {
  const { incoming, outgoing, outgoingChunks } = makeStreams()
  const conn = new RpcConnection(incoming, outgoing, 200)
  const large = "é".repeat(150)
  conn.onRequest("large", () => large)
  await assert.rejects(
    conn.sendRequest("ping", large),
    (error: any) => error.code === ErrorCode.InternalError && /too large/.test(error.message)
  )
  conn.sendNotification("note", large)
  incoming.push(JSON.stringify({ jsonrpc: "2.0", id: 5, method: "large" }) + "\n")
  await new Promise((r: any) => setTimeout(r, 10))
  const frames = readFrames(outgoingChunks)
  assert.equal(frames.length, 1, "only the answer, as an error")
  assert.equal(frames[0].id, 5)
  assert.match(frames[0].error.message, /too large/)
  conn.close()
})

test("Malformed JSON produces a parse error frame", async () => {
  const { incoming, outgoing, outgoingChunks } = makeStreams()
  const conn = new RpcConnection(incoming, outgoing)
  incoming.push("not json\n")
  await new Promise((r: any) => setTimeout(r, 10))
  const frames = readFrames(outgoingChunks)
  assert.equal(frames[0].error.code, ErrorCode.ParseError)
  conn.close()
})

test("RpcResponseError is an Error instance and preserves code/message/data on the wire", async () => {
  const { incoming, outgoing, outgoingChunks } = makeStreams()
  const conn = new RpcConnection(incoming, outgoing)
  conn.onRequest("missingCallback", async () => {
    const err = new RpcResponseError(ErrorCode.MethodNotFound, "No provider callback", {
      token: 42,
    })
    assert.ok(err instanceof Error)
    throw err
  })
  incoming.push(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "missingCallback" }) + "\n")
  await new Promise((r: any) => setTimeout(r, 10))
  const frames = readFrames(outgoingChunks)
  assert.deepEqual(frames[0], {
    jsonrpc: "2.0",
    id: 9,
    error: {
      code: ErrorCode.MethodNotFound,
      message: "No provider callback",
      data: { token: 42 },
    },
  })
  conn.close()
})
