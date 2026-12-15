import { test } from "node:test"
import assert from "node:assert/strict"
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider"
import { generateText, streamText, tool, type ToolSet } from "ai"
import { MockLanguageModelV4, convertArrayToReadableStream } from "ai/test"
import { z } from "zod"
import { createResultArchive } from "./tool-result-archive.ts"
import { builtinToModelOutput, type AiSdkModelOutput } from "../../tools/adapters/ai-sdk-output.ts"
import {
  createAiSdkToolSearchController,
  markAiSdkToolSource,
} from "../../tools/adapters/ai-sdk-tool-search.ts"
import { PLUGIN_TOOLS_SERVER_NAME } from "../../policy/tool-catalog/names.ts"
import { createToolPermissionGate } from "../../policy/permission/ai-sdk-gate.ts"
import { capToolResults } from "../../context/tool-result-cap.ts"

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const large = JSON.stringify({
  rows: [{ name: "尾巴", other: '😀字"\\'.repeat(1155) }, { name: null }],
})

function fixture(overrides: Partial<Parameters<typeof createResultArchive>[0]> = {}) {
  const archive = createResultArchive({
    options: { compaction: { maxToolResultTokens: 128 } },
    gate: createToolPermissionGate({ sendOptions: { permissionMode: "bypassPermissions" } }),
    ...overrides,
  })!
  const toolDef = tool({
    inputSchema: z.object({}),
    execute: async () => large,
    toModelOutput: builtinToModelOutput,
  })
  const tools: ToolSet = archive.bind({
    mcp__docs__get: toolDef,
    plugin_action: markAiSdkToolSource({ ...toolDef }, { serverName: PLUGIN_TOOLS_SERVER_NAME }),
    native: { ...toolDef },
  })
  const map = async (output: unknown, key = "mcp__docs__get") =>
    tools[key]!.toModelOutput!({ input: {}, toolCallId: "tool", output } as never)
  const read = async (result_id: string, more: Record<string, unknown> = {}) => {
    const value = await tools.read_tool_result!.execute!({ result_id, ...more } as never, {
      toolCallId: "reader",
      messages: [],
      context: undefined,
    })
    assert.ok(bytes({ type: "text", value }) <= 512)
    return JSON.parse(String(value)) as {
      body_text: string
      missing_fields?: string[]
      truncated_arrays?: number
      next_offset?: number
    }
  }
  return { archive, tools, map, read }
}

function handle(output: AiSdkModelOutput) {
  const id = JSON.stringify(output).match(/[a-f0-9-]{36}/)?.[0]
  assert.ok(id, "expected a session handle")
  return id
}

test("bounded UTF-8 pages reassemble a long escaped scalar without splitting code points", async () => {
  const { map, read, archive } = fixture()
  const output = await map(large)
  const id = handle(output)
  assert.ok(bytes(output) <= 512)
  assert.match(JSON.stringify(output), /rows\[\]\.other/)
  let body = ""
  let offset = 0
  for (;;) {
    const page = await read(id, { offset })
    assert.ok(page.body_text.isWellFormed())
    body += page.body_text
    if (!page.next_offset) break
    assert.ok(page.next_offset > offset)
    offset = page.next_offset
  }
  assert.equal(body, large)
  await assert.rejects(read(id, { offset: large.length }), /offset/)
  await assert.rejects(read(id, { max_items: 0 }))
  await assert.rejects(read(id, { fields: ["x..y"] }), /field path/)
  archive.close()
})

test("the reader returns only projected fields, bounded arrays and missing metadata", async () => {
  const { map, read, archive } = fixture()
  const id = handle(await map(large, "plugin_action"))
  const page = await read(id, { fields: ["rows[].name", "absent"], max_items: 1 })
  assert.deepEqual(JSON.parse(page.body_text), { rows: [{ name: "尾巴" }] })
  assert.deepEqual(page.missing_fields, ["absent"])
  assert.equal(page.truncated_arrays, 1)
  assert.equal(page.next_offset, undefined)
  assert.deepEqual(await map(large, "native"), { type: "text", value: large })
  archive.close()
})

test("expiry, clear, quota, and disposal never reopen an old entry", async () => {
  let now = 100
  const { map, read, archive } = fixture({ now: () => now })
  const second = fixture()
  const first = handle(await map(large))
  await assert.rejects(second.read(first), /unavailable/)
  for (let i = 0; i < 16; i++) await map(large)
  await assert.rejects(read(first), /unavailable/)
  const expired = handle(await map(large))
  now += 300001
  await assert.rejects(read(expired), /unavailable/)
  const revoked = handle(await map(large))
  archive.clear()
  await assert.rejects(read(revoked), /unavailable/)
  const last = handle(await map(large))
  archive.close()
  await assert.rejects(read(last), /unavailable/)
  second.archive.close()
})

test("reads run the gate, worker admission and review with validated input", async () => {
  let denied = false
  const calls: string[] = []
  const { map, read, archive } = fixture({
    gate: Object.assign(
      async (name: string, input: unknown) => {
        calls.push(name)
        if (denied) throw new Error("denied")
        return { ...(input as object), fields: ["rows[].name"] }
      },
      { canRequest: () => true }
    ),
    worker: {
      async admit() {
        calls.push("admit")
      },
      assertAllowed() {
        calls.push("assert")
      },
      assertOpen() {},
    },
    review: async (_name, _toolId, output) => {
      calls.push("review")
      assert.doesNotMatch(String(output), /other/)
      return JSON.stringify({ body_text: "reviewed" })
    },
  })
  const id = handle(await map(large))
  assert.equal((await read(id)).body_text, "reviewed")
  assert.deepEqual(calls, ["mcp__cognia-tools__read_tool_result", "admit", "assert", "review"])
  denied = true
  await assert.rejects(read(id), /denied/)
  archive.close()
})

test("text, error-free media and duplicate JSON blocks preserve their distinct representations", async () => {
  const { map, read, archive } = fixture()
  assert.deepEqual(await map("hello"), { type: "text", value: "hello" })
  const image = { type: "image", mimeType: "image/png", data: "eA==" }
  const text = { type: "text", text: large }
  const output = await map({ content: [text, image, text, { type: "text", text: "important" }] })
  assert.equal(output.type, "content")
  assert.equal(output.value.length, 3)
  assert.equal(output.value[1]?.type, "file")
  assert.equal(output.value[2]?.type, "text")
  const page = await read(handle(output), { fields: ["rows[].name"] })
  assert.deepEqual(JSON.parse(page.body_text), { rows: [{ name: "尾巴" }, { name: null }] })
  archive.close()
})

test("compaction retains the handle after more than one shortening", async () => {
  const { map, archive } = fixture()
  const model = await map(large)
  const id = handle(model)
  const messages = [{ role: "tool", content: [{ type: "tool-result", output: model }] }]
  const once = capToolResults(messages, { maxToolResultTokens: 15 })
  const twice = capToolResults(once, { maxToolResultTokens: 4 })
  assert.ok(JSON.stringify(twice).includes(id))
  archive.close()
})

test("SDK response messages carry the handle but execution events retain the whole payload", async () => {
  const { archive, tools, read } = fixture()
  const model = new MockLanguageModelV4({
    doGenerate: {
      content: [{ type: "tool-call", toolCallId: "mcp", toolName: "mcp__docs__get", input: "{}" }],
      finishReason: { unified: "tool-calls", raw: "tool_calls" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 1, text: 1, reasoning: undefined },
      },
      warnings: [],
    },
  })
  const output = await generateText({
    model,
    tools,
    messages: [{ role: "user", content: "Find names" }],
  })
  assert.equal(output.toolResults[0]!.output, large)
  const messages = JSON.stringify(output.response.messages)
  assert.doesNotMatch(messages, /尾巴/)
  const id = messages.match(/result_id=([a-f0-9-]{36})/)?.[1]
  assert.ok(id)
  assert.match((await read(id, { fields: ["rows[].name"] })).body_text, /尾巴/)
  archive.close()
})

for (const maxActiveTools of [1, 2]) {
  test(`streaming recovers a deferred field through ${maxActiveTools} tool slot(s) at a one-token hint`, async (t) => {
    const compaction = { maxToolResultTokens: 1 }
    const { archive, tools } = fixture({ options: { compaction } })
    t.after(() => archive.close())
    const source = tools.mcp__docs__get!
    const execute = t.mock.fn(source.execute!)
    source.execute = execute
    const search = createAiSdkToolSearchController({
      tools,
      sendOptions: { compaction, toolSearchMode: "on", engineMode: "minimal" },
      maxActiveTools,
    })!
    const via = maxActiveTools === 1 ? "ToolSearch" : "call_deferred_tool"
    let step = 0
    const model = new MockLanguageModelV4({
      doStream: async ({ prompt }) => {
        step++
        const result_id = JSON.stringify(prompt).match(/result_id=([a-f0-9-]{36})/)?.[1]
        const input =
          step === 1
            ? { tool_name: "mcp__docs__get", arguments: {} }
            : step === 2
              ? { query: "select:read_tool_result" }
              : { tool_name: "read_tool_result", arguments: { result_id, fields: ["rows[].name"] } }
        const chunks: LanguageModelV4StreamPart[] =
          step < 4
            ? [
                {
                  type: "tool-call",
                  toolCallId: "c" + step,
                  toolName: step === 2 ? "ToolSearch" : via,
                  input: JSON.stringify(input),
                },
              ]
            : [
                { type: "text-start", id: "t" },
                { type: "text-delta", id: "t", delta: "done" },
                { type: "text-end", id: "t" },
              ]
        return {
          stream: convertArrayToReadableStream<LanguageModelV4StreamPart>([
            ...chunks,
            {
              type: "finish",
              finishReason: { unified: step < 4 ? "tool-calls" : "stop", raw: undefined },
              usage: {
                inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
            },
          ]),
        }
      },
    })
    const result = streamText({
      model,
      prompt: "Find names",
      tools: search.tools,
      prepareStep: search.prepareStep!,
      stopWhen: ({ steps }) => steps.length >= 4,
    })
    assert.equal(await result.text, "done")
    const calls = model.doStreamCalls
    assert.equal(calls.length, 4)
    for (const call of calls) {
      assert.deepEqual(
        call.tools?.map((tool) => tool.name),
        search.activeToolNames()
      )
      assert.equal(call.tools?.length, maxActiveTools)
    }
    const summary = JSON.stringify(calls[1]!.prompt.at(-1))
    assert.match(summary, /result_id=/)
    assert.doesNotMatch(summary, /尾巴/)
    const discovery = JSON.stringify(calls[2]!.prompt.at(-1))
    assert.match(discovery, /schemaFragment/)
    assert.match(discovery, /result_id/)
    assert.match(JSON.stringify(calls[3]!.prompt.at(-1)), /尾巴/)
    assert.equal(execute.mock.callCount(), 1)
  })
}

test("a result still being mapped cannot cross a request boundary", async () => {
  const { archive, map } = fixture()
  try {
    const pending = map(large)
    archive.clear()
    await assert.rejects(pending, /unavailable/)
    handle(await map(large))
  } finally {
    archive.close()
  }
})

test("a catalog refresh evicts only the affected server and rejects a late result after removal", async () => {
  const { archive, map, read } = fixture()
  const source = handle(await map(large))
  const independent = handle(await map(large, "plugin_action"))
  archive.refreshServer("docs", {})
  await assert.rejects(read(source), /unavailable/)
  assert.match((await read(independent, { fields: ["rows[].name"] })).body_text, /尾巴/)
  await assert.rejects(map(large), /unavailable/)
  archive.close()
})

test("a hard denial of the reader preserves the original mapper without offering a dead handle", async () => {
  const options = {
    compaction: { maxToolResultTokens: 128 },
    permissionRuleset: { "mcp__cognia-tools__read_tool_result": "deny" },
  }
  const archive = createResultArchive({
    options,
    gate: createToolPermissionGate({ sendOptions: options }),
  })
  assert.equal(archive, undefined)
})

test("source revocation during review drops the page, even after the reader itself was admitted", async () => {
  const sendOptions: { permissionMode: string; toolPermissionRules?: unknown } = {
    permissionMode: "bypassPermissions",
  }
  const { archive, map, read } = fixture({
    gate: createToolPermissionGate({ sendOptions }),
    review: async () => {
      sendOptions.toolPermissionRules = [{ tool: "mcp__docs__get", decision: "deny" }]
    },
  })
  const id = handle(await map(large))
  await assert.rejects(read(id), /unavailable/)
  delete sendOptions.toolPermissionRules
  await assert.rejects(read(id), /unavailable/)
  archive.close()
})

test("the byte quota evicts before the entry count and oversize results never advertise a handle", async () => {
  const { archive, map, read } = fixture()
  const body = JSON.stringify({ text: "水".repeat(300_000) })
  const id = handle(await map(body))
  for (let i = 0; i < 4; i++) await map(body)
  await assert.rejects(read(id), /unavailable/)
  const output = await map(JSON.stringify({ text: "水".repeat(350_000) }))
  assert.doesNotMatch(JSON.stringify(output), /result_id/)
  assert.match(JSON.stringify(output), /archive limit/)
  archive.close()
})

test("deep JSON without a safe outline stays recoverable through unprojected pages", async () => {
  const { archive, map, read } = fixture()
  const deep = "[".repeat(14_000) + "0" + "]".repeat(14_000)
  const id = handle(await map(deep))
  const page = await read(id)
  assert.ok(deep.startsWith(page.body_text))
  assert.ok(page.next_offset)
  archive.close()
})

test("reviewed page text still passes the PII gate with injection protection off", async () => {
  const { archive, map, read } = fixture({
    options: {
      compaction: { maxToolResultTokens: 128 },
      contentSafety: { injectionProtection: false },
    },
    review: async () => JSON.stringify({ body_text: "person@example.com" }),
  })
  try {
    const page = await read(handle(await map(large)), { fields: ["rows[].name"] })
    assert.equal(page.body_text, "<EMAIL_001>")
  } finally {
    archive.close()
  }
})

test("disabling compaction leaves the reader off even with a previously saved budget", () => {
  assert.equal(
    createResultArchive({
      options: { compaction: { enabled: false, maxToolResultTokens: 256 } },
      gate: createToolPermissionGate({ sendOptions: { permissionMode: "bypassPermissions" } }),
    }),
    undefined
  )
})
