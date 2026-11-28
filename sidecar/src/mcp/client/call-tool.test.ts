import { test } from "node:test"
import assert from "node:assert/strict"

import { callOneMcpTool } from "./call-tool.ts"

test("connects only the named server, offers only the named tool, and closes", async () => {
  const seen: unknown[] = []
  let closed = 0
  const result = await callOneMcpTool({
    mcpServers: {
      fs: { type: "stdio", command: "fs-server" },
      other: { type: "stdio", command: "other-server" },
    },
    server: "fs",
    tool: "read",
    input: { path: "a" },
    signal: new AbortController().signal,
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
