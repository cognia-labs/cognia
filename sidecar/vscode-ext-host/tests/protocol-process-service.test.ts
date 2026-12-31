import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const { ProtocolProcessService } = await import("../dist/protocol-process-service.js")
const { reportProcessesTo } = await import("../dist/process-tree.js")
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

/** A service with the notifications it sent and the processes it reported. */
function watchedService(t: any) {
  const notifications: any[] = []
  const reports: any[] = []
  reportProcessesTo((method, { pid }) => reports.push([method, pid]))
  const service = new ProtocolProcessService((method, params) =>
    notifications.push({ method, params })
  )
  t.after(async () => {
    await service.stopAll()
    reportProcessesTo(() => {})
  })
  const states = () =>
    notifications.filter((n) => n.method === "protocol:state").map((n) => n.params)
  return { service, states, reports }
}

const session = { ownerId: "managed-pro:acme", serverId: "debug" }
const node = (script: string) => ({
  ...session,
  family: "dap" as const,
  command: process.execPath,
  args: ["-e", script],
  transport: "stdio" as const,
})

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(what: string, done: () => boolean) {
  const deadline = Date.now() + 10_000
  while (!done()) {
    assert.ok(Date.now() < deadline, what)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test("the end of a process names the process, so a newer one is not mistaken for it", async (t: any) => {
  const { service, states, reports } = watchedService(t)
  const first = await service.start(node("setTimeout(() => {}, 300)"))
  assert.equal(typeof first.processGeneration, "string")
  assert.equal(
    (await service.start(node("setTimeout(() => {}, 300)"))).processGeneration,
    first.processGeneration,
    "a start of a running process returns that process"
  )
  await until("the end is reported", () => states().length === 1)
  assert.equal(states()[0].processGeneration, first.processGeneration)
  const second = await service.start(node("setInterval(() => {}, 1000)"))
  assert.notEqual(second.processGeneration, first.processGeneration)
  await service.stop(session.ownerId, session.serverId)
  assert.equal(states().length, 1, "a requested stop is no news")
  assert.deepEqual(
    reports.map(([method]) => method),
    ["host:processStarted", "host:processEnded", "host:processStarted", "host:processEnded"]
  )
  assert.equal(reports[0][1], reports[1][1])
})

test("a command that does not exist fails the start", async (t: any) => {
  const { service } = watchedService(t)
  await assert.rejects(service.start({ ...node(""), command: "/nonexistent/adapter" }), /ENOENT/)
  assert.deepEqual(service.status(), [])
})

test("a server that ends before its endpoint is open fails the start at once", async (t: any) => {
  const { service } = watchedService(t)
  const started = Date.now()
  await assert.rejects(
    service.start({
      ...node("process.exit(3)"),
      transport: "socket",
      endpoint: "tcp://127.0.0.1:9",
      startupTimeoutMs: 30_000,
    }),
    /IDE_PROTOCOL_PROCESS_EXITED: code=3/
  )
  assert.ok(Date.now() - started < 10_000)
})

test("starts that arrive together get the same ready connection", async (t: any) => {
  const { service } = watchedService(t)
  const input = {
    ...session,
    family: "mcp" as const,
    command: process.execPath,
    args: [fixture, "mcp"],
    transport: "stdio" as const,
  }
  const [first, second] = await Promise.all([service.start(input), service.start(input)])
  assert.ok(first.endpoint)
  assert.deepEqual(second, first)
})

test("output without an end stops the process and reports it", async (t: any) => {
  const { service, states } = watchedService(t)
  await service.start(node("setInterval(() => {}, 1000)"))
  const tracked = [...(service as any).processes.values()][0]
  tracked.child.stdout.emit("data", Buffer.alloc(16 * 1024 * 1024 + 8_193))
  assert.equal(states().length, 1)
  assert.match(states()[0].error, /IDE_PROTOCOL_FRAME_TOO_LARGE/)
})

test("a request that cannot be written leaves nothing waiting", async (t: any) => {
  const { service } = watchedService(t)
  await service.start(node("setInterval(() => {}, 1000)"))
  const message = { seq: 1, type: "request", arguments: "x".repeat(17 * 1024 * 1024) }
  await assert.rejects(service.request({ ...session, message }), /IDE_PROTOCOL_FRAME_TOO_LARGE/)
  assert.equal([...(service as any).processes.values()][0].pending.size, 0)
})

test(
  "what a process started ends with it",
  { skip: process.platform === "win32" },
  async (t: any) => {
    const { service, states } = watchedService(t)
    const directory = mkdtempSync(join(tmpdir(), "cognia-protocol-"))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const pidFile = join(directory, "pid")
    const child = `process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)`
    await service.start(
      node(`
        const { pid } = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "ignore" })
        require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(pid))
        process.exit(0)`)
    )
    await until("the end is reported", () => states().length === 1)
    const pid = Number(readFileSync(pidFile, "utf8"))
    await until("the descendant is gone", () => !isRunning(pid))
  }
)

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
