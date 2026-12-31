import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"

import { callOneMcpTool } from "./call-tool.ts"

/**
 * A stdio server of our own that writes its process id to a file when it starts
 * and then does what `body` says. `started()` returns the ids seen so far.
 */
function recordingServer(t: TestContext, body: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "mcp-hook-tool-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const script = path.join(dir, "server.mjs")
  const seen = path.join(dir, "started")
  writeFileSync(seen, "")
  writeFileSync(
    script,
    `import { appendFileSync } from "node:fs"\n` +
      `appendFileSync(${JSON.stringify(seen)}, process.pid + "\\n")\n${body}\n`
  )
  return {
    entry: { type: "stdio", command: process.execPath, args: [script] },
    started: () => readFileSync(seen, "utf8").split("\n").filter(Boolean).map(Number),
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(condition: () => boolean, what: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`)
    await delay(20)
  }
}

test("connects only the named server, offers only the named tool, and closes", async () => {
  const seen: unknown[] = []
  let closed = 0
  const signal = new AbortController().signal
  const result = await callOneMcpTool({
    mcpServers: {
      fs: { type: "stdio", command: "fs-server" },
      other: { type: "stdio", command: "other-server" },
    },
    server: "fs",
    tool: "read",
    input: { path: "a" },
    signal,
    build: (async (options: Record<string, unknown>) => {
      seen.push(options)
      return {
        tools: {
          mcp__fs__read: {
            execute: async (args: unknown) => ({
              content: [{ type: "text", text: JSON.stringify(args) }],
            }),
          },
        },
        close: async () => void closed++,
      }
    }) as never,
  })
  assert.deepEqual(result, { content: [{ type: "text", text: '{"path":"a"}' }] })
  assert.deepEqual(seen, [
    {
      mcpServers: { fs: { type: "stdio", command: "fs-server" } },
      allowedTools: ["mcp__fs__read"],
      signal,
    },
  ])
  assert.equal(closed, 1)
})

test("names a server that is not configured and a tool the server does not offer", async () => {
  const signal = new AbortController().signal
  await assert.rejects(
    callOneMcpTool({ mcpServers: {}, server: "fs", tool: "read", input: {}, signal }),
    /MCP server fs is not configured/
  )
  let closed = 0
  await assert.rejects(
    callOneMcpTool({
      mcpServers: { fs: { type: "stdio", command: "x" } },
      server: "fs",
      tool: "read",
      input: {},
      signal,
      build: (async () => ({ tools: {}, close: async () => void closed++ })) as never,
    }),
    /offers no tool read/
  )
  assert.equal(closed, 1)
})

test("a call aborted before it starts connects nothing", async () => {
  let builds = 0
  await assert.rejects(
    callOneMcpTool({
      mcpServers: { fs: { type: "stdio", command: "x" } },
      server: "fs",
      tool: "read",
      input: {},
      signal: AbortSignal.abort(new Error("hook stopped")),
      build: (async () => {
        builds++
        return { tools: {}, close: async () => {} }
      }) as never,
    }),
    /hook stopped/
  )
  assert.equal(builds, 0)
})

test("an abort between two tries of a crashing server starts no further process", async (t) => {
  const server = recordingServer(t, "process.exit(1)")
  const abort = new AbortController()
  const call = callOneMcpTool({
    mcpServers: { crash: server.entry },
    server: "crash",
    tool: "run",
    input: {},
    signal: abort.signal,
  })
  const failed = assert.rejects(call, /hook stopped/)
  await until(() => server.started().length === 1, "the first try")
  const abortedAt = Date.now()
  abort.abort(new Error("hook stopped"))
  await failed
  assert.ok(Date.now() - abortedAt < 1_000, "the call ends when it is aborted")
  // Long enough for both tries that would have followed (after 200 and 400 ms).
  await delay(1_200)
  assert.equal(server.started().length, 1)
})

test("an abort during the handshake ends the process that was being started", async (t) => {
  // Reads its input and never answers, like a server that hangs while loading.
  const server = recordingServer(t, "process.stdin.resume()\nsetInterval(() => {}, 1_000)")
  const abort = new AbortController()
  const call = callOneMcpTool({
    mcpServers: { silent: server.entry },
    server: "silent",
    tool: "run",
    input: {},
    signal: abort.signal,
  })
  const failed = assert.rejects(call, /hook stopped/)
  await until(() => server.started().length === 1, "the server process")
  const [pid] = server.started() as [number]
  t.after(() => {
    if (isAlive(pid)) process.kill(pid, "SIGKILL")
  })
  abort.abort(new Error("hook stopped"))
  await failed
  // It keeps running when its input closes, so it has been told to stop as well.
  assert.equal(isAlive(pid), false)
  assert.equal(server.started().length, 1)
})
