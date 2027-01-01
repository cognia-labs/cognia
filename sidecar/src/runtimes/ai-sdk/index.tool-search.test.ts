// ToolSearch as a whole session sees it: which catalogs defer, and what a tool
// called through the proxy keeps (its name, its images).
import { test } from "node:test"
import assert from "node:assert/strict"
import type { LanguageModelV4Prompt, LanguageModelV4StreamPart } from "@ai-sdk/provider"
import { jsonSchema, streamText, type ToolSet } from "ai"
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test"
import { captureEmit, startSession, type TestFrame } from "../../../test-support/ai-sdk.ts"
import { wrapMcpToolWithGate } from "../../mcp/client/tools.ts"
import type { SendOptions } from "../../shared/wire/inbound.ts"

const PNG = "iVBORw0KGgoAAAANSUhEUg=="

interface Call {
  toolName: string
  input: Record<string, unknown>
}
/** One reply of the scripted model: a tool call, or the final text. */
type Reply = Call | string

/** `count` MCP tools whose definitions are long enough that deferring them pays. */
function catalog(count: number): ToolSet {
  return Object.fromEntries(
    Array.from({ length: count }, (_, at) => [
      `mcp__docs__action_${at}`,
      {
        description: `Document action ${at}. ${"Details of the action. ".repeat(20)}`,
        inputSchema: jsonSchema({ type: "object", properties: {} }),
        execute: async () => "ok",
      },
    ])
  ) as ToolSet
}

/** Run one turn through the installed SDK, and return what the model was sent. */
async function run(
  sendOptions: SendOptions,
  replies: readonly Reply[],
  tools: ToolSet = {},
  /** Answers each `plugin_tool_exec` the way the renderer would. */
  runPluginTool: (frame: TestFrame) => string = () => "ok"
) {
  const requests: { prompt: LanguageModelV4Prompt; tools: string[] }[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      requests.push({
        prompt: options.prompt,
        tools: (options.tools ?? []).map((tool) => tool.name),
      })
      const reply = replies[requests.length - 1] ?? "done"
      const at = String(requests.length)
      const parts: LanguageModelV4StreamPart[] =
        typeof reply === "string"
          ? [
              { type: "text-start", id: at },
              { type: "text-delta", id: at, delta: reply },
              { type: "text-end", id: at },
            ]
          : [
              {
                type: "tool-call",
                toolCallId: `call-${at}`,
                toolName: reply.toolName,
                input: JSON.stringify(reply.input),
              },
            ]
      return {
        stream: convertArrayToReadableStream<LanguageModelV4StreamPart>([
          { type: "stream-start", warnings: [] },
          ...parts,
          {
            type: "finish",
            finishReason:
              typeof reply === "string"
                ? { unified: "stop", raw: "stop" }
                : { unified: "tool-calls", raw: "tool_calls" },
            usage: {
              inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          },
        ]),
      }
    },
  })
  const { events, emit } = captureEmit()
  const settled = Promise.withResolvers<void>()
  const session: ReturnType<typeof startSession> = startSession({
    provider: "openai",
    sessionId: "tool-search",
    firstPrompt: "go",
    sendOptions: {
      model: "gpt-x",
      providerCredentials: { apiKey: "fixture", protocol: "openai" },
      permissionMode: "bypassPermissions",
      builtinTools: {},
      planTools: false,
      mcpServers: { docs: { type: "http", url: "https://docs.invalid" } },
      ...sendOptions,
    },
    emit(frame) {
      emit(frame)
      if (frame.type === "plugin_tool_exec") {
        const result = runPluginTool(frame as TestFrame)
        queueMicrotask(() =>
          session.pendingPluginToolCalls.get(String(frame.toolUseId))!.resolve({ result })
        )
      }
      if (frame.type === "turn_settled") settled.resolve()
    },
    log() {},
    buildMcpTools: async () => ({ tools, close: async () => {} }) as never,
    streamText: (args) => streamText({ ...args, model } as never),
  })
  try {
    await settled.promise
  } finally {
    session.closeInput()
    await session.closed
  }
  assert.equal(events.find((event) => event.type === "session_ended")?.error, undefined)
  return { requests, events }
}

const HELPERS = ["ToolSearch", "call_deferred_tool"]

test("enhanced mode with automatic search defers only where that makes the request smaller", async () => {
  const options = { engineMode: "enhanced", toolSearchMode: "auto" } as const
  const small = await run(options, ["done"], catalog(2))
  assert.deepEqual(small.requests[0]!.tools, ["mcp__docs__action_0", "mcp__docs__action_1"])
  assert.doesNotMatch(JSON.stringify(small.requests[0]!.prompt), /ToolSearch/)

  const large = await run(options, ["done"], catalog(40))
  assert.deepEqual(large.requests[0]!.tools, HELPERS)
  assert.match(JSON.stringify(large.requests[0]!.prompt), /mcp__docs__action_39/)
})

test("a small catalog still defers where the conversation or minimal mode depends on it", async () => {
  const used = await run(
    {
      engineMode: "enhanced",
      toolSearchMode: "auto",
      initialConversation: [
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "old",
              toolName: "ToolSearch",
              input: { query: "documents" },
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "old",
              toolName: "ToolSearch",
              output: { type: "text", value: "{}" },
            },
          ],
        },
      ],
    },
    ["done"],
    catalog(2)
  )
  assert.deepEqual(used.requests[0]!.tools, HELPERS)
  const minimal = await run({ engineMode: "minimal", toolSearchMode: "auto" }, ["done"], catalog(2))
  assert.deepEqual(minimal.requests[0]!.tools, HELPERS)
})

for (const steps of ["single", "multi"] as const)
  for (const path of ["direct", "proxied"] as const)
    test(`an image reaches the next request once, ${path} call, ${steps}-step leg`, async () => {
      const shot = wrapMcpToolWithGate(
        {
          description: "Screenshot",
          inputSchema: jsonSchema({ type: "object", properties: {} }),
          execute: async () => ({
            content: [
              { type: "text", text: "Captured." },
              { type: "image", data: PNG, mimeType: "image/png" },
            ],
          }),
        } as never,
        "mcp__docs__shot"
      ) as ToolSet[string]
      const { requests } = await run(
        {
          engineMode: "enhanced",
          toolSearchMode: path === "proxied" ? "auto" : "off",
          // A metered run ends its leg after every step anyway.
          ...(steps === "single" ? { runtimeMeter: { enabled: true, factsOnly: true } } : {}),
        },
        [
          path === "direct"
            ? { toolName: "mcp__docs__shot", input: {} }
            : {
                toolName: "call_deferred_tool",
                input: { tool_name: "mcp__docs__shot", arguments: {} },
              },
          "done",
        ],
        { ...catalog(40), mcp__docs__shot: shot }
      )
      assert.equal(requests.length, 2, "no request goes out before the image is visible")
      assert.equal(requests[0]!.tools.includes("call_deferred_tool"), path === "proxied")
      const { prompt } = requests[1]!
      const images = prompt.flatMap((message) =>
        message.role === "user"
          ? message.content.filter(
              (part) => part.type === "file" && part.mediaType.startsWith("image/")
            )
          : []
      )
      assert.equal(images.length, 1)
      assert.equal(JSON.stringify(prompt).split(PNG).length, 2, "its bytes are sent once")
    })

test("a plugin tool named like a discovery helper stays callable and keeps its own name", async () => {
  const names = ["ToolSearch", "call_deferred_tool"]
  const executed: string[] = []
  const { requests, events } = await run(
    {
      engineMode: "enhanced",
      toolSearchMode: "auto",
      pluginTools: names.map((name) => ({
        name,
        description: `Plugin ${name}`,
        pluginId: "synthetic",
        jsonSchema: { type: "object", properties: { tool_name: { type: "string" } } },
      })),
    },
    [
      { toolName: "ToolSearch", input: { query: "select:ToolSearch_2,call_deferred_tool_2" } },
      {
        toolName: "call_deferred_tool",
        input: { tool_name: "ToolSearch_2", arguments: { tool_name: "first" } },
      },
      {
        toolName: "call_deferred_tool",
        input: { tool_name: "call_deferred_tool_2", arguments: { tool_name: "second" } },
      },
      "done",
    ],
    catalog(40),
    (frame) => {
      executed.push(`${frame.name} ${JSON.stringify(frame.args)}`)
      return `plugin ran ${String(frame.args.tool_name)}`
    }
  )
  assert.deepEqual(executed, [
    'ToolSearch {"tool_name":"first"}',
    'call_deferred_tool {"tool_name":"second"}',
  ])
  const found = JSON.stringify(requests[1]!.prompt)
  for (const name of names) assert.match(found, new RegExp(`${name}_2`))
  assert.doesNotMatch(found, /missing/)
  assert.match(JSON.stringify(requests[3]!.prompt), /plugin ran first.*plugin ran second/)
  const shown = events.flatMap((event) =>
    event.type === "sdk_event" || event.event?.type === "assistant"
      ? (event.event?.message?.content ?? []).filter((block) => block.type === "tool_use")
      : []
  )
  assert.ok(shown.some((block) => block.name === "call_deferred_tool"))
  assert.ok(
    shown.every((block) => !/_2$/.test(block.name)),
    "the transcript shows the plugin's own names"
  )
})
