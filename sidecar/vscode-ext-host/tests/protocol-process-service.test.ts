import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const { ProtocolProcessService } = await import("../dist/protocol-process-service.js")
const fixture = fileURLToPath(new URL("./fixtures/echo-protocol.ts", import.meta.url))

test("DAP stdio uses Content-Length framing and correlates request_seq", async (t: any) => {
  const service = new ProtocolProcessService(() => undefined)
  t.after(() => service.stopAll())
  await service.start({
    ownerId: "managed-pro:acme",
    serverId: "debug",
    family: "dap",
    command: process.execPath,
    args: [fixture, "dap"],
    transport: "stdio",
  })
  const response: any = await service.request({
    ownerId: "managed-pro:acme",
    serverId: "debug",
    message: { seq: 7, type: "request", command: "launch", arguments: { program: "a" } },
  })
  assert.equal(response.request_seq, 7)
  assert.deepEqual(response.body, { echoed: { program: "a" } })
})

test("DAP cancellation rejects the pending request and forwards a cancel request", async (t: any) => {
  const service = new ProtocolProcessService(() => undefined)
  t.after(() => service.stopAll())
  await service.start({
    ownerId: "managed-pro:acme",
    serverId: "debug",
    family: "dap",
    command: process.execPath,
    args: [fixture, "dap"],
    transport: "stdio",
  })
  const pending = service.request({
    ownerId: "managed-pro:acme",
    serverId: "debug",
    requestId: "broker-request-1",
    message: { seq: 9, type: "request", command: "hang" },
  })
  assert.equal(service.cancel("managed-pro:acme", "debug", "broker-request-1"), true)
  await assert.rejects(pending, /IDE_PROTOCOL_REQUEST_CANCELLED/)
})

test("MCP stdio is exposed through an authenticated loopback HTTP relay", async (t: any) => {
  const service = new ProtocolProcessService(() => undefined)
  t.after(() => service.stopAll())
  const started = await service.start({
    ownerId: "managed-pro:acme",
    serverId: "tools",
    family: "mcp",
    command: process.execPath,
    args: [fixture, "mcp"],
    transport: "stdio",
  })
  assert.match(started.endpoint!, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  const unauthorized = await fetch(started.endpoint!, { method: "POST", body: "{}" })
  assert.equal(unauthorized.status, 401)
  const response = await fetch(started.endpoint!, {
    method: "POST",
    headers: { ...started.headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 1, result: { echoed: {} } })
})

test("unsupported non-loopback endpoints fail before spawning", async () => {
  const service = new ProtocolProcessService(() => undefined)
  await assert.rejects(
    service.start({
      ownerId: "managed-pro:acme",
      serverId: "remote",
      family: "mcp",
      command: process.execPath,
      transport: "http",
      endpoint: "https://example.com/mcp",
    }),
    /IDE_PROTOCOL_ENDPOINT_NOT_LOOPBACK/
  )
})

test("invalid process resource limits fail before spawning", async () => {
  const service = new ProtocolProcessService(() => undefined)
  await assert.rejects(
    service.start({
      ownerId: "managed-pro:acme",
      serverId: "invalid-limit",
      family: "dap",
      command: process.execPath,
      transport: "stdio",
      memoryLimitMb: 1,
    }),
    /IDE_PROTOCOL_MEMORY_LIMIT_INVALID/
  )
})

test("resource monitor follows the child lifetime and malformed DAP stops only its service", async (t: any) => {
  const service = new ProtocolProcessService(() => undefined)
  t.after(() => service.stopAll())
  const input = {
    ownerId: "managed-pro:acme",
    serverId: "debug",
    family: "dap" as const,
    command: process.execPath,
    args: [fixture, "dap"],
    transport: "stdio" as const,
    memoryLimitMb: 256,
  }
  await service.start(input)
  const tracked = [...(service as any).processes.values()][0]
  assert.equal(typeof tracked.disposeResourceMonitor, "function")
  await service.start(input)
  assert.equal(typeof tracked.disposeResourceMonitor, "function")
  const pending = service.request({
    ...input,
    message: { seq: 9, type: "request", command: "hang" },
  })
  tracked.child.stdout.emit("data", Buffer.from("bad frame\r\n\r\n"))
  await assert.rejects(pending, /IDE_PROTOCOL_FRAME_MALFORMED/)
  assert.equal(tracked.disposeResourceMonitor, undefined)
})

test(
  "quick pick closes on dismissal before loading and on load rejection",
  { timeout: 1500 },
  async () => {
    const { showQuickPick } = await import("../dist/vscode-shim/quick-input.js")
    let event: any
    let id: string | undefined
    const closes: string[] = []
    const connection = {
      onRequest(_method: string, callback: any) {
        event = callback
      },
      async sendRequest(_method: string, state: { sessionId: string }) {
        id = state.sessionId
      },
      async sendNotification(method: string) {
        closes.push(method)
      },
    }
    const result = showQuickPick(connection as any, "test", new Promise<string[]>(() => {}))
    event({ sessionId: id, event: { type: "hide" } })
    assert.equal(await result, undefined)
    await assert.rejects(
      showQuickPick(connection as any, "test", Promise.reject(Error("load failed"))),
      /load failed/
    )
    assert.deepEqual(closes, ["window:quickInputClose"])
  }
)
