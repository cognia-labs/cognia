import type { MCPClientConfig } from "@ai-sdk/mcp"
import http from "node:http"
import type { AddressInfo } from "node:net"
import test from "node:test"
import assert from "node:assert/strict"

import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import { SseError } from "@modelcontextprotocol/sdk/client/sse.js"
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import {
  callMcpToolViaClient,
  discoverMcpServer,
  getMcpPromptViaClient,
  isMcpHttpUnauthorized,
  readMcpResourceViaClient,
  type McpEphemeralCallOptions,
} from "./discovery.ts"

test("classifies only the SDK's own HTTP 401 errors as unauthorized", () => {
  assert.equal(isMcpHttpUnauthorized(new UnauthorizedError("expired")), true)
  assert.equal(isMcpHttpUnauthorized(new StreamableHTTPError(401, "denied")), true)
  assert.equal(isMcpHttpUnauthorized(new SseError(401, "denied", undefined as never)), true)
  assert.equal(isMcpHttpUnauthorized(new StreamableHTTPError(500, "boom")), false)
  // A tool's own error text, or a code a server chose, is not an HTTP status.
  assert.equal(isMcpHttpUnauthorized(new Error("HTTP 401 Unauthorized")), false)
  assert.equal(isMcpHttpUnauthorized(Object.assign(new Error("x"), { code: 401 })), false)
  assert.equal(isMcpHttpUnauthorized("401"), false)
})

test("refuses offline discovery before constructing an HTTP transport", async () => {
  await assert.rejects(
    discoverMcpServer(
      { transport: "http", config: { url: "https://example.com/mcp" } },
      {
        sandboxPolicy: { enabled: true, network: "off" },
        createEgressGuard() {
          throw new Error("unexpected egress guard")
        },
      }
    ),
    /blocked by sandbox/
  )
})

test("discovers normalized capabilities and guarantees teardown", async () => {
  const calls: string[] = []
  const guard = {
    fetch: async () => new Response(),
    close: async () => {
      calls.push("guard.close")
    },
  }
  const client = {
    listTools: async () => ({
      tools: [{ name: "search", description: "Search", inputSchema: { type: "object" } }],
    }),
    listResources: async () => ({ resources: [{ uri: "docs://root", name: "Docs" }] }),
    experimental_listPrompts: async () => ({ prompts: [{ name: "review" }] }),
    close: async () => calls.push("client.close"),
  }
  let clientConfig!: MCPClientConfig

  const result = await discoverMcpServer(
    {
      transport: "http",
      config: { url: "https://mcp.example/rpc", headers: { authorization: "ephemeral" } },
    },
    {
      createEgressGuard: () => guard,
      createClient: async (config) => {
        clientConfig = config
        return client
      },
    }
  )

  assert.ok("url" in clientConfig.transport)
  assert.equal(clientConfig.transport.redirect, "error")
  assert.equal(clientConfig.transport.fetch, guard.fetch)
  assert.deepEqual(result.tools, [
    { name: "search", description: "Search", inputSchema: { type: "object" } },
  ])
  assert.deepEqual(result.resources, [{ uri: "docs://root", name: "Docs" }])
  assert.deepEqual(result.prompts, [{ name: "review" }])
  assert.deepEqual(calls, ["client.close", "guard.close"])
})

test("treats unsupported optional capability lists as empty", async () => {
  const methodNotFound = Object.assign(new Error("Method not found"), { code: -32601 })
  const result = await discoverMcpServer(
    { transport: "stdio", config: { command: "fixture" } },
    {
      StdioTransport: class StdioTransport {
        async start() {}
        async send() {}
        async close() {}
      },
      createClient: async () => ({
        listTools: async () => ({ tools: [] }),
        listResources: async () => {
          throw methodNotFound
        },
        experimental_listPrompts: async () => {
          throw methodNotFound
        },
        close: async () => undefined,
      }),
    }
  )

  assert.deepEqual(result.resources, [])
  assert.deepEqual(result.prompts, [])
})

test("closes the guarded dispatcher when connection fails", async () => {
  let closed = 0
  await assert.rejects(
    discoverMcpServer(
      { transport: "sse", config: { url: "https://mcp.example/sse" } },
      {
        createEgressGuard: () => ({
          fetch: async () => new Response(),
          close: async () => {
            closed += 1
          },
        }),
        createClient: async () => {
          throw new Error("offline")
        },
      }
    ),
    /offline/
  )
  assert.equal(closed, 1)
})

const stdioServer = { transport: "stdio", config: { command: "fixture" } }
class NoopStdioTransport {
  async start() {}
  async send() {}
  async close() {}
}

function undeclared(capability: string) {
  return async () => {
    throw new Error(`Server does not support ${capability}`)
  }
}

test("discovers each legitimate capability subset without a false failure", async () => {
  const subsets = [
    { capabilities: { tools: {} }, expect: [1, 0, 0] },
    { capabilities: { resources: {} }, expect: [0, 1, 0] },
    { capabilities: { prompts: {} }, expect: [0, 0, 1] },
  ]
  for (const subset of subsets) {
    const called: string[] = []
    const result = await discoverMcpServer(stdioServer, {
      StdioTransport: NoopStdioTransport,
      createClient: async () => ({
        initializeResult: { capabilities: subset.capabilities },
        listTools: async () => {
          called.push("tools")
          if (!("tools" in subset.capabilities)) throw new Error("Server does not support tools")
          return { tools: [{ name: "search" }] }
        },
        listResources: async () => {
          called.push("resources")
          if (!("resources" in subset.capabilities)) {
            throw new Error("Server does not support resources")
          }
          return { resources: [{ uri: "docs://root" }] }
        },
        experimental_listPrompts: async () => {
          called.push("prompts")
          if (!("prompts" in subset.capabilities))
            throw new Error("Server does not support prompts")
          return { prompts: [{ name: "review" }] }
        },
        close: async () => undefined,
      }),
    })
    assert.equal(result.ok, true)
    assert.deepEqual(
      [result.tools.length, result.resources.length, result.prompts.length],
      subset.expect
    )
    // Undeclared capabilities are never requested.
    assert.deepEqual(called, Object.keys(subset.capabilities))
  }
})

test("treats the SDK's local undeclared-capability rejection as empty when capabilities are unknown", async () => {
  const result = await discoverMcpServer(stdioServer, {
    StdioTransport: NoopStdioTransport,
    createClient: async () => ({
      listTools: async () => ({ tools: [{ name: "search" }] }),
      listResources: undeclared("resources"),
      experimental_listPrompts: undeclared("prompts"),
      close: async () => undefined,
    }),
  })
  assert.deepEqual(result.tools, [{ name: "search" }])
  assert.deepEqual(result.resources, [])
  assert.deepEqual(result.prompts, [])
})

test("keeps real failures of a declared capability", async () => {
  await assert.rejects(
    discoverMcpServer(stdioServer, {
      StdioTransport: NoopStdioTransport,
      createClient: async () => ({
        initializeResult: { capabilities: { tools: {}, resources: {} } },
        listTools: async () => ({ tools: [] }),
        listResources: async () => {
          throw new Error("connection reset")
        },
        experimental_listPrompts: undeclared("prompts"),
        close: async () => undefined,
      }),
    }),
    /connection reset/
  )
})

test("follows nextCursor through every page of each list", async () => {
  const cursors: Record<string, unknown[]> = { tools: [], resources: [], prompts: [] }
  const result = await discoverMcpServer(stdioServer, {
    StdioTransport: NoopStdioTransport,
    createClient: async () => ({
      initializeResult: { capabilities: { tools: {}, resources: {}, prompts: {} } },
      listTools: async ({ params }) => {
        cursors.tools!.push(params?.cursor)
        return params?.cursor === undefined
          ? { tools: [{ name: "a" }], nextCursor: "t2" }
          : params.cursor === "t2"
            ? { tools: [], nextCursor: "t3" }
            : { tools: [{ name: "b" }] }
      },
      listResources: async ({ params }) => {
        cursors.resources!.push(params?.cursor)
        return params?.cursor === undefined
          ? { resources: [{ uri: "r://1" }], nextCursor: "r2" }
          : { resources: [{ uri: "r://2" }] }
      },
      experimental_listPrompts: async ({ params }) => {
        cursors.prompts!.push(params?.cursor)
        return params?.cursor === undefined
          ? { prompts: [{ name: "p1" }], nextCursor: "p2" }
          : { prompts: [{ name: "p2" }] }
      },
      close: async () => undefined,
    }),
  })
  assert.deepEqual(
    result.tools.map((tool) => tool.name),
    ["a", "b"]
  )
  assert.equal(result.toolCount, 2)
  assert.deepEqual(
    result.resources.map((resource) => resource.uri),
    ["r://1", "r://2"]
  )
  assert.deepEqual(
    result.prompts.map((prompt) => prompt.name),
    ["p1", "p2"]
  )
  assert.deepEqual(cursors, {
    tools: [undefined, "t2", "t3"],
    resources: [undefined, "r2"],
    prompts: [undefined, "p2"],
  })
})

test("fails instead of looping on a repeated cursor", async () => {
  await assert.rejects(
    discoverMcpServer(stdioServer, {
      StdioTransport: NoopStdioTransport,
      createClient: async () => ({
        initializeResult: { capabilities: { tools: {} } },
        listTools: async () => ({ tools: [{ name: "a" }], nextCursor: "same" }),
        listResources: undeclared("resources"),
        experimental_listPrompts: undeclared("prompts"),
        close: async () => undefined,
      }),
    }),
    /repeated cursor/
  )
})

test("preserves the metadata downstream consumers read", async () => {
  const appMeta = { ui: { resourceUri: "ui://widget/card.html" } }
  const result = await discoverMcpServer(stdioServer, {
    StdioTransport: NoopStdioTransport,
    createClient: async () => ({
      initializeResult: { capabilities: { tools: {}, prompts: {} } },
      listTools: async () => ({
        tools: [
          {
            name: "show",
            inputSchema: { type: "object" },
            outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
            _meta: appMeta,
          },
        ],
      }),
      listResources: undeclared("resources"),
      experimental_listPrompts: async () => ({
        prompts: [
          {
            name: "review",
            arguments: [
              { name: "path", description: "File", required: true },
              { description: "nameless entries are dropped" },
            ],
          },
        ],
      }),
      close: async () => undefined,
    }),
  })
  assert.deepEqual(result.tools, [
    {
      name: "show",
      inputSchema: { type: "object" },
      outputSchema: { type: "object", properties: { ok: { type: "boolean" } } },
      _meta: appMeta,
    },
  ])
  assert.deepEqual(result.prompts, [
    { name: "review", arguments: [{ name: "path", description: "File", required: true }] },
  ])
})

test("preserves ToolAnnotations during discovery and supports sidecar readResource / getPrompt", async () => {
  const discovered = await discoverMcpServer(stdioServer, {
    StdioTransport: NoopStdioTransport,
    createClient: async () => ({
      initializeResult: { capabilities: { tools: {} } },
      listTools: async () => ({
        tools: [
          {
            name: "drop_table",
            description: "Drop table",
            annotations: { title: "Drop Table", destructiveHint: true, readOnlyHint: false },
          },
        ],
      }),
      listResources: undeclared("resources"),
      experimental_listPrompts: undeclared("prompts"),
      close: async () => undefined,
    }),
  })
  assert.deepEqual(discovered.tools[0]?.annotations, {
    title: "Drop Table",
    destructiveHint: true,
    readOnlyHint: false,
  })

  let closedCount = 0
  const res = await readMcpResourceViaClient(stdioServer, "docs://guide", {
    openClient: async () => ({
      readResource: async ({ uri }) => ({
        contents: [{ uri, mimeType: "text/markdown", text: "# Guide" }],
      }),
      getPrompt: async () => ({ messages: [] }),
      close: async () => {
        closedCount += 1
      },
    }),
  })
  assert.deepEqual(res.contents, [
    { uri: "docs://guide", mimeType: "text/markdown", text: "# Guide" },
  ])

  const prompt = await getMcpPromptViaClient(
    stdioServer,
    "review",
    { path: "a.ts" },
    {
      openClient: async () => ({
        readResource: async () => ({ contents: [] }),
        getPrompt: async ({ name, arguments: args }) => ({
          description: `Review ${name}`,
          messages: [{ role: "user", content: { type: "text", text: `Inspect ${args?.path}` } }],
        }),
        close: async () => {
          closedCount += 1
        },
      }),
    }
  )
  assert.equal(prompt.description, "Review review")
  assert.equal(prompt.messages.length, 1)
  assert.equal(closedCount, 2)
})

test("callMcpToolViaClient runs an ephemeral tool call and closes the client (A3)", async () => {
  let closed = 0
  const result = await callMcpToolViaClient(
    { transport: "stdio", config: { command: "npx", args: [] } },
    "list-events",
    { calendarId: "primary" },
    {
      openClient: async () => ({
        readResource: async () => ({ contents: [] }),
        getPrompt: async () => ({ messages: [] }),
        callTool: async ({ name, arguments: args }) => ({
          isError: false,
          content: [{ type: "text", text: `${name}:${String(args?.calendarId)}` }],
        }),
        close: async () => {
          closed += 1
        },
      }),
    }
  )
  assert.equal(result.isError, false)
  assert.deepEqual(result.content, [{ type: "text", text: "list-events:primary" }])
  assert.equal(closed, 1)
})

test("callMcpToolViaClient enforces pre-aborted signal and remaining wall-clock budget (Wave 7 #7)", async () => {
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    () =>
      callMcpToolViaClient(
        { transport: "stdio", config: { command: "npx", args: [] } },
        "list-events",
        {},
        { signal: ac.signal }
      ),
    /aborted/i
  )

  // Slow openClient consuming the full timeout budget must not get a fresh second timeout for callTool.
  let called = false
  await assert.rejects(
    () =>
      callMcpToolViaClient(
        { transport: "stdio", config: { command: "npx", args: [], timeout: 20 } },
        "list-events",
        {},
        {
          openClient: async () => {
            await new Promise((r) => setTimeout(r, 35))
            return {
              readResource: async () => ({ contents: [] }),
              getPrompt: async () => ({ messages: [] }),
              callTool: async () => {
                called = true
                return { isError: false, content: [] }
              },
              close: async () => undefined,
            }
          },
        }
      ),
    (error: unknown) =>
      error instanceof Error &&
      /timed out/i.test(error.message) &&
      (error as { notSent?: unknown }).notSent === true
  )
  assert.equal(called, false)
})

test("a failure says it was not sent only when the server was never asked", async () => {
  const entry = { transport: "stdio" as const, config: { command: "npx", args: [] } }
  const call = (openClient: McpEphemeralCallOptions["openClient"]) =>
    callMcpToolViaClient(entry, "send", {}, { openClient }).then(
      () => assert.fail("the call must fail"),
      (error: Error & { notSent?: unknown }) => error
    )

  const unreachable = await call(async () => {
    throw new Error("ECONNREFUSED")
  })
  assert.equal(unreachable.message, "ECONNREFUSED")
  assert.equal(unreachable.notSent, true)

  const lost = await call(async () => ({
    readResource: async () => ({ contents: [] }),
    getPrompt: async () => ({ messages: [] }),
    callTool: async () => {
      throw new Error("connection closed")
    },
    close: async () => undefined,
  }))
  assert.equal(lost.message, "connection closed")
  assert.equal(lost.notSent, undefined)
})

for (const ending of ["an abort", "its time limit"] as const) {
  test(`${ending} ends the discovery of a server that accepts the request and stays silent`, async (t) => {
    let requests = 0
    let ended = 0
    const server = http.createServer((_req, res) => {
      requests += 1
      res.on("close", () => (ended += 1))
      // An event stream that is open and never names its endpoint.
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.flushHeaders()
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const { port } = server.address() as AddressInfo
    const abort = new AbortController()
    let outcome: unknown = "still waiting"
    discoverMcpServer(
      {
        transport: "sse",
        config: { url: `http://127.0.0.1:${port}/sse`, allowPrivateNetwork: true },
      },
      { signal: abort.signal, timeoutMs: ending === "an abort" ? 10_000 : 300 }
    ).catch((error: Error) => (outcome = error.message))
    const wait = async (done: () => boolean) => {
      for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 20))
    }
    await wait(() => requests === 1)
    if (ending === "an abort") abort.abort(new Error("stopped"))
    await wait(() => outcome !== "still waiting")
    assert.match(String(outcome), ending === "an abort" ? /stopped/ : /timed out after 300ms/)
    await wait(() => ended === 1)
    assert.equal(ended, 1)
  })
}
