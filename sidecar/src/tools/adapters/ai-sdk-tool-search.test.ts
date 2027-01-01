import { test } from "node:test"
import assert from "node:assert/strict"

import { jsonSchema, tool } from "ai"
import type { Tool } from "ai"
import { z } from "zod"

import { TOOL_NAMES_BY_CATEGORY } from "../../policy/tool-catalog/catalog.ts"
import type { ConversationMessage } from "../../shared/wire/conversation.ts"
import {
  AI_SDK_CALL_DEFERRED_TOOL_NAME,
  AI_SDK_TOOL_SEARCH_NAME,
  conversationUsedToolSearch,
  createAiSdkToolSearchController,
  deferralPaysOff,
  definitionSize,
  markAiSdkToolSource,
  replaceServerTools,
  shouldAutoDeferTools,
  type AiSdkToolSearchController,
} from "./ai-sdk-tool-search.ts"

/** A stand-in AI SDK tool: the controller reads only its description. */
function fakeTool(description: string): Tool {
  return { description, execute: async () => "ok" } as unknown as Tool
}

interface SearchOutput {
  query: string
  matches: {
    name: string
    description: string
    alternatives?: string[]
    inputSchema?: Record<string, unknown>
  }[]
  activated: string[]
  missing?: string[]
  remaining?: string[]
  nextOffset?: number
  schemaPages?: number
  schemaFragment?: string
  nextSchemaOffset?: number
  note?: string
  parameters?: string[]
  omittedParameters?: number
}

/** Call the controller's ToolSearch the way the model does, and parse its reply. */
async function search(
  controller: AiSdkToolSearchController | null,
  input: { query: string; limit?: number; offset?: number; schemaOffset?: number }
): Promise<SearchOutput> {
  const execute = controller!.tools[AI_SDK_TOOL_SEARCH_NAME]!.execute as (
    input: unknown
  ) => Promise<string>
  return JSON.parse(await execute(input)) as SearchOutput
}

test("schema telemetry counts the serialized name, description and resolved tool schema", async () => {
  const schema = { type: "object" as const, properties: { query: { type: "string" as const } } }
  const definition = { description: "search", inputSchema: jsonSchema(schema) }
  assert.equal(
    await definitionSize("lookup", definition),
    JSON.stringify({ name: "lookup", description: "search", input_schema: schema }).length
  )
  assert.equal(
    await definitionSize("bad", {
      get inputSchema() {
        throw new Error("bad schema")
      },
    }),
    null
  )
})

test("tool search stays disabled unless the resolved runtime policy enables it", () => {
  assert.equal(createAiSdkToolSearchController({ tools: { read: fakeTool("Read a file") } }), null)
})

test("phase control stays resident ahead of pins even as the provider cap tightens", async () => {
  for (const engineMode of ["minimal", "enhanced"] as const) {
    const controller = createAiSdkToolSearchController({
      tools: {
        read: fakeTool("Read a file"),
        grep: fakeTool("Find text"),
        handoff_to_executor: fakeTool("Hand off the plan"),
      },
      force: true,
      sendOptions: { engineMode, alwaysLoadTools: ["read"] },
      phaseControl: "handoff_to_executor",
      maxActiveTools: 3,
    })
    assert.ok(controller)
    assert.ok(controller.activeToolNames().includes("handoff_to_executor"))
    controller.setMaxActiveTools(2)
    assert.deepEqual(controller.activeToolNames(), ["ToolSearch", "handoff_to_executor"])
    const invoke = controller.tools.ToolSearch!.execute as (args: unknown) => Promise<unknown>
    assert.equal(await invoke({ tool_name: "grep", arguments: {} }), "ok")
    controller.setMaxActiveTools(1)
    assert.deepEqual(controller.activeToolNames(), ["ToolSearch"])
    const combined = controller.tools.ToolSearch!.execute as (args: unknown) => Promise<unknown>
    assert.equal(await combined({ tool_name: "handoff_to_executor", arguments: {} }), "ok")
  }
})

test("minimal pins the exact authorized L1 and defers legacy pins without listing the catalog", async () => {
  const tools = {
    read: markAiSdkToolSource(fakeTool("read a file"), { serverName: "cognia-tools" }),
    file_info: markAiSdkToolSource(fakeTool("file info"), {
      serverName: "cognia-tools",
      alwaysLoad: true,
    }),
    mcp__external__read: fakeTool("external read"),
    mcp__external__list: fakeTool("external list"),
  }
  const sendOptions = {
    engineMode: "minimal",
    toolSearchMode: "on",
    alwaysLoadServers: ["external"],
    alwaysLoadTools: ["read"],
  }
  const controller = createAiSdkToolSearchController({
    tools,
    sendOptions,
    residentTools: ["file_info"],
  })!
  assert.deepEqual(controller.activeToolNames().sort(), [
    "ToolSearch",
    "call_deferred_tool",
    "read",
  ])
  assert.equal(controller.deferredToolsPrompt(), null)
  const found = await search(controller, { query: "select:file_info" })
  assert.equal(found.matches[0]?.name, "file_info")
  for (const strategy of ["native-anthropic", "native-openai"] as const) {
    const native = createAiSdkToolSearchController({
      tools,
      sendOptions,
      strategy,
      nativeToolSearch: fakeTool("native search"),
    })!
    assert.deepEqual(native.deferredToolNames(), [
      "file_info",
      "mcp__external__list",
      "mcp__external__read",
    ])
    assert.equal(native.tools.read, tools.read)
    assert.deepEqual(native.tools.file_info?.providerOptions, {
      [strategy.split("-")[1]!]: { deferLoading: true },
    })
  }
})

test("source metadata helper tolerates non-tools and accepts callable tool objects", () => {
  assert.equal(markAiSdkToolSource(null, { alwaysLoad: true }), null)
  const callable = () => {}
  assert.equal(markAiSdkToolSource(callable, { alwaysLoad: true }), callable)
})

test("an enabled empty catalog still exposes ToolSearch safely", async () => {
  const controller = createAiSdkToolSearchController({
    sendOptions: { toolSearchEnabled: true },
  })

  assert.deepEqual(controller!.prepareStep!().activeTools, [AI_SDK_TOOL_SEARCH_NAME])
  const output = await search(controller, { query: "anything" })
  assert.deepEqual(output.matches, [])
})

test("initial active tools contain ToolSearch, call_deferred_tool (when deferred exist), and always-load tools", () => {
  const read = fakeTool("Read a file")
  const write = fakeTool("Write a file")
  markAiSdkToolSource(read, { serverName: "cognia-tools", alwaysLoad: true })
  markAiSdkToolSource(write, { serverName: "cognia-tools" })

  const controller = createAiSdkToolSearchController({
    tools: { write, read },
    sendOptions: { toolSearchEnabled: true },
  })

  assert.deepEqual(Object.keys(controller!.tools), [
    AI_SDK_TOOL_SEARCH_NAME,
    AI_SDK_CALL_DEFERRED_TOOL_NAME,
    "read",
    "write",
  ])
  assert.deepEqual(controller!.prepareStep!().activeTools, [
    AI_SDK_TOOL_SEARCH_NAME,
    AI_SDK_CALL_DEFERRED_TOOL_NAME,
    "read",
  ])
})

test("static-proxy ToolSearch returns full inputSchema without mutating activeTools, and call_deferred_tool executes target with multimodal output", async () => {
  const received: unknown[] = []
  const write = tool({
    description: "Create or replace a file",
    inputSchema: z.object({ path: z.string(), content: z.string() }),
    execute: async (input) => {
      received.push(input)
      return { content: [{ type: "image", data: "abc", mimeType: "image/png" }] }
    },
    toModelOutput: ({ output }) => ({
      type: "content",
      value: [{ type: "text", text: `multimodal:${JSON.stringify(output)}` }],
    }),
  })
  const read = fakeTool("Read files without modifying them")
  markAiSdkToolSource(read, { serverName: "cognia-tools", alwaysLoad: true })

  const controller = createAiSdkToolSearchController({
    tools: { read, write, git_status: fakeTool("Inspect repository status") },
    sendOptions: { toolSearchEnabled: true },
  })!
  const beforeActive = controller.prepareStep!().activeTools
  const output = (await search(controller, { query: "write file", limit: 1 })) as SearchOutput & {
    matches: Array<{ name: string; description: string; inputSchema?: Record<string, unknown> }>
    invokeVia?: string
  }

  assert.deepEqual(output.activated, ["write"])
  assert.equal(output.matches[0]!.name, "write")
  assert.equal(output.invokeVia, AI_SDK_CALL_DEFERRED_TOOL_NAME)
  assert.equal(output.matches[0]!.inputSchema?.type, "object")
  assert.deepEqual(
    controller.prepareStep!().activeTools,
    beforeActive,
    "top-level activeTools must remain 100% static to preserve prompt KV caches"
  )

  const proxyExec = controller.tools[AI_SDK_CALL_DEFERRED_TOOL_NAME]!.execute as (
    input: unknown,
    opts: unknown
  ) => Promise<unknown>
  const proxyResult = await proxyExec(
    { tool_name: "write", arguments: { path: "a.txt", content: "hi" } },
    { toolCallId: "tc-1", messages: [] }
  )
  assert.deepEqual(received, [{ path: "a.txt", content: "hi" }])
  const modelOut = controller.tools[AI_SDK_CALL_DEFERRED_TOOL_NAME]!.toModelOutput!({
    toolCallId: "tc-1",
    input: { tool_name: "write", arguments: { path: "a.txt", content: "hi" } },
    output: proxyResult,
  } as never)
  assert.match(JSON.stringify(modelOut), /multimodal:.*image\/png/)
})

test("alwaysLoadServers matches sanitized MCP server names via toolNameAliases", () => {
  const remote = fakeTool("Remote lookup")
  const controller = createAiSdkToolSearchController({
    tools: { mcp__my_server__lookup: remote, other: fakeTool("Other") },
    sendOptions: { toolSearchEnabled: true, alwaysLoadServers: ["my.server"] },
    toolNameAliases: new Map([["mcp__my_server__lookup", "mcp__my.server__lookup"]]),
  })!
  assert.ok(controller.activeToolNames().includes("mcp__my_server__lookup"))
  assert.deepEqual(controller.deferredToolNames(), ["other"])
})

test("native-anthropic and native-openai strategies attach deferLoading without prepareStep mutation", () => {
  const read = markAiSdkToolSource(fakeTool("Read"), { alwaysLoad: true })
  const write = fakeTool("Write")
  const nativeTool = fakeTool("Native tool search")

  const anth = createAiSdkToolSearchController({
    tools: { read, write },
    sendOptions: { toolSearchEnabled: true },
    strategy: "native-anthropic",
    nativeToolSearch: nativeTool,
  })!
  assert.equal(anth.strategy, "native-anthropic")
  assert.equal(anth.prepareStep, undefined)
  assert.equal(anth.deferredToolsPrompt(), null)
  assert.deepEqual((anth.tools.write as { providerOptions?: unknown }).providerOptions, {
    anthropic: { deferLoading: true },
  })
  assert.equal((anth.tools.read as { providerOptions?: unknown }).providerOptions, undefined)

  const oai = createAiSdkToolSearchController({
    tools: { read, write },
    sendOptions: { toolSearchEnabled: true },
    strategy: "native-openai",
    nativeToolSearch: nativeTool,
  })!
  assert.equal(oai.strategy, "native-openai")
  assert.equal(oai.prepareStep, undefined)
  assert.deepEqual((oai.tools.write as { providerOptions?: unknown }).providerOptions, {
    openai: { deferLoading: true },
  })
})

test("replacing a server's original definitions refreshes discovery without changing resident tools", async () => {
  const read = markAiSdkToolSource(fakeTool("Read"), { alwaysLoad: true })
  const oldTool = markAiSdkToolSource(fakeTool("Old docs tool"), { serverName: "docs" })
  const tools = { read, mcp__docs__old: oldTool }
  const build = () =>
    createAiSdkToolSearchController({
      tools,
      sendOptions: { toolSearchEnabled: true },
    })!
  const before = build().activeToolNames()
  replaceServerTools(tools, "docs", {
    mcp__docs__fresh: fakeTool("Fresh docs search"),
  })
  const controller = build()
  assert.deepEqual(controller.activeToolNames(), before)
  assert.deepEqual(controller.deferredToolNames(), ["mcp__docs__fresh"])
  const found = await search(controller, { query: "fresh docs" })
  assert.equal(found.matches[0]?.name, "mcp__docs__fresh")
})

test("shouldAutoDeferTools triggers above 30 tools or large schema byte threshold", async () => {
  assert.equal(await shouldAutoDeferTools(manyTools(10)), false)
  assert.equal(await shouldAutoDeferTools(manyTools(31)), true)
})

test("select: returns exact permitted names and never invents absent tools", async () => {
  const controller = createAiSdkToolSearchController({
    tools: {
      edit: fakeTool("Edit text"),
      bash: fakeTool("Run a shell command"),
    },
    sendOptions: { toolSearchEnabled: true },
  })
  const output = await search(controller, {
    query: "select:bash,denied_tool,edit",
  })

  assert.deepEqual(output.activated, ["bash", "edit"])
  assert.deepEqual(output.missing, ["denied_tool"])
})

test("configured always-load servers and namespaced tools map onto AI SDK keys", () => {
  const write = fakeTool("Write a file")
  const plugin = fakeTool("Plugin operation")
  const remote = fakeTool("Remote lookup")
  markAiSdkToolSource(write, { serverName: "cognia-tools" })
  markAiSdkToolSource(plugin, { serverName: "cognia-plugin-tools" })

  const controller = createAiSdkToolSearchController({
    tools: {
      write,
      plugin_action: plugin,
      mcp__remote__lookup: remote,
    },
    sendOptions: {
      toolSearchEnabled: true,
      alwaysLoadServers: ["cognia-plugin-tools", "remote"],
      alwaysLoadTools: ["mcp__cognia-tools__write"],
    },
  })

  assert.deepEqual(controller!.prepareStep!().activeTools, [
    AI_SDK_TOOL_SEARCH_NAME,
    "mcp__remote__lookup",
    "plugin_action",
    "write",
  ])
})

test("free-text discovery respects the per-call result limit", async () => {
  const controller = createAiSdkToolSearchController({
    tools: {
      file_a: fakeTool("File operation A"),
      file_b: fakeTool("File operation B"),
      file_c: fakeTool("File operation C"),
    },
    sendOptions: { toolSearchEnabled: true },
  })
  const output = await search(controller, { query: "file", limit: 2 })

  assert.equal(output.matches.length, 2)
  assert.equal(output.activated.length, 2)
})

test("free-text ranking prioritizes an exact name over a name substring", async () => {
  const controller = createAiSdkToolSearchController({
    tools: {
      status: fakeTool("Exact status"),
      git_status: fakeTool("Repository status"),
    },
    sendOptions: { toolSearchEnabled: true, alwaysLoadTools: ["status"] },
  })
  const exact = await search(controller, { query: "status", limit: 1 })
  const substring = await search(controller, { query: "git_stat", limit: 1 })

  assert.equal(exact.matches[0]!.name, "status")
  assert.equal(substring.matches[0]!.name, "git_status")
  assert.ok(controller!.prepareStep!().activeTools.includes("status"))
})

test("exact selection also respects the per-call limit", async () => {
  const controller = createAiSdkToolSearchController({
    tools: {
      a: fakeTool("A"),
      b: fakeTool("B"),
      c: fakeTool("C"),
    },
    sendOptions: { toolSearchEnabled: true },
  })
  const output = await search(controller, {
    query: "select:c,b,a",
    limit: 2,
  })

  assert.deepEqual(output.activated, ["c", "b"])
  assert.deepEqual(output.remaining, ["a"])
})

test("static caps reserve the final helper count even when all tools start pinned", async () => {
  for (const limit of [1, 2, 8]) {
    const tools = manyTools(10)
    const c = createAiSdkToolSearchController({
      tools,
      sendOptions: { toolSearchEnabled: true, alwaysLoadTools: Object.keys(tools) },
      maxActiveTools: limit,
    })!
    assert.equal(c.activeToolNames().length, limit)
    const result = (await search(c, { query: "select:t009" })) as SearchOutput & {
      invokeVia: string
    }
    assert.ok(c.activeToolNames().includes(result.invokeVia))
    assert.equal(
      await c.tools[result.invokeVia]!.execute!({ tool_name: "t009", arguments: {} } as never, {
        toolCallId: "probe",
        messages: [],
        context: undefined,
      }),
      "ok"
    )
    if (limit === 1) assert.doesNotMatch(c.deferredToolsPrompt()!, /call_deferred_tool/)
  }
})

test("native search switches to a capped proxy when the extra definition no longer fits", () => {
  for (const initial of [null, 8]) {
    const c = createAiSdkToolSearchController({
      tools: manyTools(8),
      force: true,
      strategy: "native-openai",
      nativeToolSearch: fakeTool("native"),
      maxActiveTools: initial,
    })!
    c.setMaxActiveTools(8)
    assert.equal(c.strategy, "static-proxy")
    assert.ok(c.activeToolNames().length <= 8)
    assert.ok(c.prepareStep!().activeTools.includes("call_deferred_tool"))
  }
})

test("pin an unambiguous bare MCP name, report ambiguous candidates without pinning both", () => {
  const warnings: string[] = []
  const c = createAiSdkToolSearchController({
    tools: {
      mcp__foo__lookup: fakeTool("foo"),
      mcp__bar__lookup: fakeTool("bar"),
      mcp__bar__only: fakeTool("only"),
    },
    sendOptions: { toolSearchMode: "on", alwaysLoadTools: ["only", "lookup"] },
    onWarning: (message: string) => warnings.push(message),
  })!
  assert.deepEqual(c.deferredToolNames(), ["mcp__bar__lookup", "mcp__foo__lookup"])
  assert.match(warnings.join(" "), /mcp__bar__lookup.*mcp__foo__lookup/)
})

test("rank common English and Chinese tasks equally against the permitted catalog", async () => {
  const tasks = [
    ["file_search", "查找文件", "file search"],
    ["git_history", "查看提交历史", "git history"],
    ["lsp_goto_definition", "代码定义", "go to definition"],
    ["content_search", "搜索文本", "search text"],
    ["git_status", "工作区状态", "git status"],
  ] as const
  const names = Object.values(TOOL_NAMES_BY_CATEGORY).flat()
  const c = createAiSdkToolSearchController({
    force: true,
    tools: Object.fromEntries(names.map((name) => [name, fakeTool(name)])),
  })
  for (const [expected, zh, en] of tasks) {
    for (const query of [zh, en])
      assert.equal((await search(c, { query })).matches[0]?.name, expected, query)
  }
})

test("exact selection distinguishes overflow from missing and batches return bounded summaries", async () => {
  const c = createAiSdkToolSearchController({
    force: true,
    tools: manyTools(7),
    sendOptions: { compaction: { maxToolResultTokens: 512 } },
  })!
  const out = await search(c, { query: "select:t003,t002,t004,bogus,t001,t000,t006,t005" })
  assert.deepEqual(out.activated, ["t003", "t002", "t004", "t001", "t000"])
  assert.deepEqual(out.remaining, ["t006", "t005"])
  assert.deepEqual(out.missing, ["bogus"])
  assert.ok(out.matches.every((entry) => !entry.inputSchema))
  assert.ok(JSON.stringify(out).length <= 2048)
  assert.equal((await search(c, { query: "select:t006" })).matches[0]!.inputSchema?.type, "object")
})

test("oversized single schemas can be read losslessly through individually bounded JSON pages", async () => {
  const schema = {
    type: "object" as const,
    properties: { value: { type: "string" as const, description: '"hello"'.repeat(2500) } },
  }
  const c = createAiSdkToolSearchController({
    force: true,
    tools: {
      big: tool({ inputSchema: jsonSchema(schema), description: "x".repeat(5000) }),
    },
    sendOptions: { compaction: { maxToolResultTokens: 512 } },
  })!
  let offset = 0
  let joined = ""
  for (let page = 0; page < 30; page++) {
    const raw = await c.tools.ToolSearch!.execute!(
      { query: "select:big", schemaOffset: offset } as never,
      { toolCallId: "q", messages: [], context: undefined }
    )
    assert.ok(String(raw).length <= 2048)
    const obj = JSON.parse(String(raw))
    joined += obj.schemaFragment
    if (obj.nextSchemaOffset === undefined) break
    assert.ok(obj.nextSchemaOffset > offset)
    offset = obj.nextSchemaOffset
  }
  assert.deepEqual(JSON.parse(joined), schema)
})

test("compact discovery and schema pages retain equivalent reads within the byte limit", async () => {
  const description = "lookup stock price " + "📈股票报价".repeat(150)
  const schema = {
    type: "object" as const,
    properties: { symbol: { type: "string" as const, description } },
  }
  const candidate = (serverName: string) =>
    markAiSdkToolSource(tool({ description, inputSchema: jsonSchema(schema) }), {
      serverName,
      readCandidateName: "get",
    })
  const controller = createAiSdkToolSearchController({
    tools: { a: candidate("a"), b: candidate("b"), c: fakeTool(description) },
    sendOptions: {
      toolSearchEnabled: true,
      compaction: { maxToolResultTokens: 128 },
      mcpCachedTools: {
        a: [{ name: "get", reviewedRead: { group: "stock", quality: -1, preferred: false } }],
        b: [{ name: "get", reviewedRead: { group: "stock", quality: 0, preferred: true } }],
      },
    },
  })!
  const discover = async (limit: number, schemaOffset: number) => {
    const raw = await controller.tools.ToolSearch!.execute!(
      { query: "lookup stock", limit, schemaOffset } as never,
      { toolCallId: "q", messages: [], context: undefined }
    )
    assert.ok(Buffer.byteLength(String(raw)) <= 512)
    const page = JSON.parse(String(raw))
    if (schemaOffset === 0) assert.deepEqual(page.matches[0], { name: "b", alternatives: ["a"] })
    else
      assert.deepEqual(
        Object.keys(page).filter((key) => key !== "nextSchemaOffset"),
        ["name", "schemaFragment"],
        "a later page of a free-text match carries its name and nothing else"
      )
    return page
  }
  assert.deepEqual((await discover(2, 0)).activated, ["b", "c"])
  let joined = ""
  for (let i = 0; i < 20; i++) {
    const page = await discover(1, joined.length)
    assert.doesNotMatch(page.schemaFragment, /[\uD800-\uDBFF]$/)
    joined += page.schemaFragment
    if (page.nextSchemaOffset === undefined) break
    assert.ok(page.schemaFragment.length > 0)
    assert.equal(page.nextSchemaOffset, joined.length)
  }
  assert.deepEqual(JSON.parse(joined), schema)
  const invalid = await controller.tools.ToolSearch!.execute!(
    { query: "select:b", schemaOffset: joined.length } as never,
    { toolCallId: "q", messages: [], context: undefined }
  )
  assert.match(JSON.parse(String(invalid)).error, /schemaOffset/)
})

test("overlong alternative lists yield space to the selected read and schema cursor", async () => {
  const names = ["best", "a".repeat(64), "b".repeat(64), "c".repeat(64)]
  const tools = Object.fromEntries(
    names.map((name) => [
      name,
      markAiSdkToolSource(
        tool({
          description: "lookup stock",
          inputSchema: jsonSchema({ type: "object", description: "items".repeat(200) }),
        }),
        { serverName: name, readCandidateName: "get" }
      ),
    ])
  )
  const controller = createAiSdkToolSearchController({
    tools: { ...tools, other: fakeTool("lookup stock") },
    sendOptions: {
      toolSearchEnabled: true,
      compaction: { maxToolResultTokens: 64 },
      mcpCachedTools: Object.fromEntries(
        names.map((name) => [
          name,
          [
            {
              name: "get",
              reviewedRead: { group: "stock", quality: 0, preferred: name === "best" },
            },
          ],
        ])
      ),
    },
  })!
  for (const limit of [1, 2]) {
    const page = await search(controller, { query: "lookup", limit })
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 256)
    assert.deepEqual(
      page.matches.map((match) => match.name),
      limit === 1 ? ["best"] : ["best", "other"]
    )
    const first = page.matches[0]!
    assert.ok(first.alternatives)
    assert.equal(first.name, "best")
    assert.ok(first.alternatives.length > 0 && first.alternatives.length < names.length - 1)
    assert.deepEqual(first.alternatives, names.slice(1, 1 + first.alternatives.length))
    if (limit === 1) assert.ok("nextSchemaOffset" in page)
  }
})

test("a single discovery slot can inspect and invoke a result reader under tiny budgets", async () => {
  const schema = {
    type: "object" as const,
    properties: {
      result_id: { type: "string" as const, description: "result handle ".repeat(25) },
    },
    required: ["result_id"],
  }
  for (const maxToolResultTokens of [1, 16, 32]) {
    const controller = createAiSdkToolSearchController({
      maxActiveTools: 1,
      force: true,
      tools: {
        read_tool_result: tool({
          inputSchema: jsonSchema<{ result_id: string }>(schema),
          execute: async ({ result_id }) => result_id,
        }),
        mcp__docs__get: fakeTool("source"),
      },
      sendOptions: { engineMode: "minimal", compaction: { maxToolResultTokens } },
    })!
    assert.deepEqual(controller.activeToolNames(), ["ToolSearch"])
    const invoke = (input: unknown) =>
      controller.tools.ToolSearch!.execute!(input as never, {
        toolCallId: "q",
        messages: [],
        context: undefined,
      })
    let joined = ""
    for (let i = 0; i < 12; i++) {
      const raw = await invoke({ query: "select:read_tool_result", schemaOffset: joined.length })
      assert.ok(Buffer.byteLength(String(raw)) <= 256)
      const page = JSON.parse(String(raw))
      if (!joined) assert.equal(page.invokeVia, "ToolSearch")
      joined += page.schemaFragment
      if (page.nextSchemaOffset === undefined) break
      assert.equal(page.nextSchemaOffset, joined.length)
    }
    assert.deepEqual(JSON.parse(joined), schema)
    assert.equal(
      await invoke({ tool_name: "read_tool_result", arguments: { result_id: "needle" } }),
      "needle"
    )
  }
})

test("select: and alwaysLoadTools accept the cognia name of a tool renamed for the provider", async () => {
  const ocr = fakeTool("Extract text from an image")
  const draw = fakeTool("Draw a diagram")
  markAiSdkToolSource(ocr, { serverName: "cognia-plugin-tools" })
  markAiSdkToolSource(draw, { serverName: "cognia-plugin-tools" })
  const controller = createAiSdkToolSearchController({
    tools: { ocr_extract: ocr, diagram_draw: draw },
    sendOptions: { toolSearchEnabled: true, alwaysLoadTools: ["diagram.draw"] },
    toolNameAliases: new Map([
      ["ocr_extract", "ocr.extract"],
      ["diagram_draw", "diagram.draw"],
    ]),
  })
  // The always-load rule was written with the cognia name and still applies.
  const active = controller!.prepareStep!().activeTools
  assert.deepEqual(active, [
    AI_SDK_TOOL_SEARCH_NAME,
    AI_SDK_CALL_DEFERRED_TOOL_NAME,
    "diagram_draw",
  ])
  const output = await search(controller, { query: "select:ocr.extract" })
  // The model is told the name it can actually call.
  assert.deepEqual(output.activated, ["ocr_extract"])
  assert.deepEqual(output.missing, undefined)
  assert.deepEqual(controller!.prepareStep!().activeTools, active)
})

/** `count` deferrable tools named `t000`…, plus any extra named tools. */
function manyTools(count: number, extra: Record<string, Tool> = {}): Record<string, Tool> {
  const tools: Record<string, Tool> = { ...extra }
  for (let i = 0; i < count; i += 1) {
    tools[`t${String(i).padStart(3, "0")}`] = fakeTool(`Plugin capability ${i}`)
  }
  return tools
}

test("a tool cap forces the controller on even when tool search is off", () => {
  const controller = createAiSdkToolSearchController({
    tools: manyTools(200),
    force: true,
    maxActiveTools: 128,
  })
  assert.ok(controller, "forced by the cap")
  assert.equal(controller!.maxActiveTools(), 128)
  assert.ok(controller!.prepareStep!().activeTools.length <= 128)
  assert.equal(controller!.deferredToolNames().length, 200)
})

test("forced resident tools stay loaded under the cap, after always-load tools", () => {
  const read = fakeTool("Read a file")
  markAiSdkToolSource(read, { serverName: "cognia-tools", alwaysLoad: true })
  const controller = createAiSdkToolSearchController({
    tools: manyTools(200, { read, write: fakeTool("Write"), edit: fakeTool("Edit") }),
    force: true,
    maxActiveTools: 128,
    residentTools: ["write", "edit", "not_owned"],
  })
  assert.deepEqual(controller!.prepareStep!().activeTools, [
    AI_SDK_TOOL_SEARCH_NAME,
    AI_SDK_CALL_DEFERRED_TOOL_NAME,
    "edit",
    "read",
    "write",
  ])
  assert.ok(!controller!.deferredToolNames().includes("write"))
  assert.ok(!controller!.deferredToolNames().includes("not_owned"), "unowned names are ignored")
})

test("a cap smaller than the resident set keeps the highest-priority prefix beside the helpers", async () => {
  const always: Record<string, Tool> = {}
  for (const name of ["a1", "a2", "a3"]) {
    always[name] = markAiSdkToolSource(fakeTool(name), { alwaysLoad: true })
  }
  const controller = createAiSdkToolSearchController({
    tools: manyTools(20, {
      ...always,
      core1: fakeTool("c1"),
      core2: fakeTool("c2"),
      core3: fakeTool("c3"),
    }),
    force: true,
    // 7 slots: the two helpers leave 5 resident.
    maxActiveTools: 7,
    // Caller order is priority order: core3 is last, so it is the one dropped.
    residentTools: ["core2", "core1", "core3"],
  })
  assert.deepEqual(controller!.prepareStep!().activeTools, [
    AI_SDK_TOOL_SEARCH_NAME,
    "a1",
    "a2",
    "a3",
    AI_SDK_CALL_DEFERRED_TOOL_NAME,
    "core1",
    "core2",
  ])
  assert.ok(controller!.deferredToolNames().includes("core3"), "the end of the list is dropped")
})

test("setMaxActiveTools only tightens, demoting resident tools from the end of the list", () => {
  const controller = createAiSdkToolSearchController({
    tools: manyTools(40),
    force: true,
    maxActiveTools: 30,
    residentTools: ["t000", "t001", "t002", "t003", "t004", "t005"],
  })!
  assert.equal(controller.prepareStep!().activeTools.length, 8)

  controller.setMaxActiveTools(6)
  assert.deepEqual(controller.prepareStep!().activeTools, [
    AI_SDK_TOOL_SEARCH_NAME,
    AI_SDK_CALL_DEFERRED_TOOL_NAME,
    "t000",
    "t001",
    "t002",
    "t003",
  ])
  assert.ok(controller.deferredToolNames().includes("t005"), "demoted tools become deferred")

  controller.setMaxActiveTools(50)
  assert.equal(controller.maxActiveTools(), 6, "a looser limit never widens the cap")
})

test("deferredToolsPrompt names every deferred tool and the cap", () => {
  const controller = createAiSdkToolSearchController({
    tools: manyTools(3, { write: fakeTool("Write") }),
    force: true,
    maxActiveTools: 128,
    residentTools: ["write"],
  })
  const prompt = controller!.deferredToolsPrompt()!
  assert.match(prompt, /at most 128 tool definitions/)
  assert.match(prompt, /select:<name>/)
  assert.match(prompt, /t000, t001, t002\.$/)
  assert.ok(!prompt.includes("write"))

  const uncapped = createAiSdkToolSearchController({
    tools: { write: fakeTool("Write") },
    sendOptions: { toolSearchEnabled: true },
  })
  assert.equal(uncapped!.maxActiveTools(), null)
  assert.match(uncapped!.deferredToolsPrompt()!, /not loaded into this conversation up front/)
})

test("free-text discovery recalls tools for Chinese queries via CJK phrase and bigram scoring", async () => {
  const controller = createAiSdkToolSearchController({
    tools: {
      query_order_history: fakeTool("查询用户的历史订单与物流状态"),
      cancel_order: fakeTool("取消未发货的订单"),
      weather_now: fakeTool("查询城市实时天气预报"),
    },
    sendOptions: { toolSearchEnabled: true },
  })

  const exactPhrase = await search(controller, { query: "历史订单", limit: 2 })
  assert.equal(exactPhrase.matches[0]!.name, "query_order_history")
  assert.ok(exactPhrase.activated.includes("query_order_history"))
  assert.ok(!exactPhrase.activated.includes("weather_now"))

  const mixedQuery = await search(controller, { query: "查找历史订单", limit: 1 })
  assert.equal(mixedQuery.matches[0]!.name, "query_order_history")
})

test("a catalog of any size adds a bounded list, and its unnamed tools can still be paged", async () => {
  const server = (serverName: string, count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, at) => [
        `mcp__${serverName}__action_${String(at).padStart(4, "0")}`,
        markAiSdkToolSource(fakeTool(`Action ${at}`), { serverName }),
      ])
    )
  const build = (count: number) =>
    createAiSdkToolSearchController({
      tools: { file_info: fakeTool("File info"), ...server("big", count), ...server("small", 2) },
      force: true,
    })!
  const prompt = build(5_000).deferredToolsPrompt()!
  assert.ok(prompt.length < 4_000, `${prompt.length}`)
  assert.equal(build(5_000).deferredToolsPrompt(), prompt, "an unchanged catalog keeps its text")
  assert.match(prompt, /mcp__big__\* \(5000 tools\)/)
  assert.match(prompt, /mcp__small__action_0001/)
  assert.match(prompt, /file_info/)

  const controller = build(20)
  const seen: string[] = []
  for (let offset: number | undefined = 0; offset !== undefined;) {
    const page = await search(controller, { query: "mcp__big__*", limit: 8, offset })
    seen.push(...page.matches.map((match) => match.name))
    offset = page.nextOffset
  }
  assert.equal(new Set(seen).size, seen.length)
  assert.deepEqual(
    seen.slice(0, 20).sort(),
    Object.keys(server("big", 20)),
    "the server's own tools come before anything else that matches"
  )
})

test("a tiny result limit still names a tool and points at the ones it left out", async () => {
  const names = Array.from({ length: 5 }, (_, at) => `mcp__records__${"long_".repeat(8)}${at}`)
  const controller = createAiSdkToolSearchController({
    tools: Object.fromEntries(names.map((name) => [name, fakeTool("Record lookup")])),
    sendOptions: { toolSearchEnabled: true, compaction: { maxToolResultTokens: 64 } },
  })
  for (const query of ["record lookup", `select:${names.join(",")}`]) {
    const seen: string[] = []
    for (let offset: number | undefined = 0, calls = 0; offset !== undefined; calls += 1) {
      assert.ok(calls < names.length, "each page moves on")
      const page: SearchOutput = await search(controller, { query, offset })
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 256)
      assert.ok(page.matches.length > 0)
      seen.push(...page.matches.map((match) => match.name))
      offset = page.nextOffset
    }
    assert.deepEqual(seen.sort(), names)
  }
})

test("names that do not exist cannot crowd out the one that does", async () => {
  const controller = createAiSdkToolSearchController({
    tools: { real_one: fakeTool("Real"), real_two: fakeTool("Real") },
    sendOptions: { toolSearchEnabled: true, compaction: { maxToolResultTokens: 64 } },
  })
  const bogus = Array.from({ length: 12 }, (_, at) => `no_such_tool_${at}_${"x".repeat(20)}`)
  const page = (await search(controller, {
    query: `select:${bogus.join(",")},real_one,real_two`,
  })) as SearchOutput & { moreMissing?: number }
  assert.deepEqual(
    page.matches.map((match) => match.name),
    ["real_one", "real_two"]
  )
  assert.equal((page.missing?.length ?? 0) + page.moreMissing!, bogus.length)
})

test("a schema is read in about the calls the first page announces, or outlined when it cannot be", async () => {
  const properties = Object.fromEntries(
    Array.from({ length: 40 }, (_, at) => [
      `field_${at}`,
      { type: "string" as const, description: `Value "${at}" 说明 `.repeat(4) },
    ])
  )
  const schema = { type: "object" as const, properties, required: ["field_9"] }
  const build = (maxToolResultTokens: number) =>
    createAiSdkToolSearchController({
      tools: { records: tool({ description: "Records", inputSchema: jsonSchema(schema) }) },
      sendOptions: { toolSearchEnabled: true, compaction: { maxToolResultTokens } },
    })

  const controller = build(128)
  let page = await search(controller, { query: "select:records" })
  const announced = page.schemaPages!
  let joined = page.schemaFragment!
  let calls = 1
  while (page.nextSchemaOffset !== undefined) {
    page = await search(controller, {
      query: "select:records",
      schemaOffset: page.nextSchemaOffset,
    })
    calls += 1
    joined += page.schemaFragment
    assert.deepEqual(
      Object.keys(page).filter((key) => key !== "nextSchemaOffset"),
      ["schemaFragment"],
      "later pages carry no envelope"
    )
  }
  assert.deepEqual(JSON.parse(joined), schema)
  assert.ok(calls <= announced && announced <= calls + 1, `${calls} calls, ${announced} announced`)

  const tooLong = await search(build(64), { query: "select:records" })
  assert.equal(tooLong.matches[0]!.name, "records")
  assert.match(tooLong.note!, /too long for this result limit \(~\d+ calls\)/)
  assert.equal(tooLong.nextSchemaOffset, undefined, "no cursor into a read that cannot finish")
  assert.match(tooLong.parameters![0]!, /^field_9/, "a required parameter comes first")
  assert.equal(tooLong.parameters!.length + tooLong.omittedParameters!, 40)
})

// T04: deferral only pays off when the deferred definitions outweigh what it
// adds (ToolSearch's own definition plus the catalog message naming them).
test("deferral does not pay off for a few tools with tiny schemas", async () => {
  const tools = Object.fromEntries(
    ["alpha", "bravo", "charlie"].map((name) => [
      name,
      tool({ description: "Lookup.", inputSchema: jsonSchema({ type: "object" }) }),
    ])
  )
  const controller = createAiSdkToolSearchController({
    tools,
    sendOptions: { toolSearchEnabled: true },
  })
  assert.equal(await deferralPaysOff(controller!), false)
})

test("deferral pays off once the deferred schemas outweigh ToolSearch and its catalog", async () => {
  const tools = Object.fromEntries(
    Array.from({ length: 10 }, (_, index) => [
      `lookup_purchase_orders_${index}`,
      tool({
        description: "Find purchase orders by customer, city and shipping window.",
        inputSchema: z.object({
          customerId: z.string().describe("Customer identifier"),
          city: z.string().optional().describe("City the order shipped to"),
          since: z.string().optional().describe("First shipping date, ISO format"),
        }),
      }),
    ])
  )
  const controller = createAiSdkToolSearchController({
    tools,
    sendOptions: { toolSearchEnabled: true },
  })
  assert.equal(await deferralPaysOff(controller!), true)
})

test("deferral never pays off when every tool is pinned resident", async () => {
  const big = tool({
    description: "x".repeat(5_000),
    inputSchema: jsonSchema({ type: "object" }),
  })
  const controller = createAiSdkToolSearchController({
    tools: { big },
    sendOptions: { toolSearchEnabled: true, alwaysLoadTools: ["big"] },
  })
  assert.deepEqual(controller!.deferredToolNames(), [])
  assert.equal(await deferralPaysOff(controller!), false)
})

test("a definition whose schema cannot be rendered keeps the user's choice", async () => {
  const broken = {
    description: "Lookup.",
    inputSchema: {
      "~standard": {
        version: 1,
        vendor: "broken",
        validate: () => ({ value: {} }),
        jsonSchema: {
          input: () => {
            throw new Error("no JSON Schema")
          },
        },
      },
    },
    execute: async () => "ok",
  } as unknown as Tool
  const controller = createAiSdkToolSearchController({
    tools: { broken },
    sendOptions: { toolSearchEnabled: true },
  })
  assert.equal(await deferralPaysOff(controller!), true)
})

test("a conversation with a ToolSearch result counts as having used it", () => {
  const result = {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "c1",
        toolName: AI_SDK_TOOL_SEARCH_NAME,
        output: { type: "text", value: "{}" },
      },
    ],
  } as unknown as ConversationMessage
  const other = {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "c2",
        toolName: "read",
        output: { type: "text", value: "" },
      },
    ],
  } as unknown as ConversationMessage
  assert.equal(conversationUsedToolSearch([other]), false)
  assert.equal(conversationUsedToolSearch([other, result]), true)
  assert.equal(
    conversationUsedToolSearch([{ role: "user", content: "hi" } as ConversationMessage]),
    false
  )
})

test("free-text discovery groups reviewed reads before the cap and never remaps exact names", async () => {
  const a = markAiSdkToolSource(fakeTool("lookup stock price"), {
    serverName: "a",
    readCandidateName: "get",
  })
  const b = markAiSdkToolSource(fakeTool("lookup stock price"), {
    serverName: "b",
    readCandidateName: "lookup",
  })
  const c = fakeTool("lookup stock price")
  const tools = { a, b, c }
  replaceServerTools(tools, "a", { a })
  const sendOptions = {
    toolSearchEnabled: true,
    mcpCachedTools: {
      a: [{ name: "get", reviewedRead: { group: "stock", quality: -1, preferred: false } }],
      b: [{ name: "lookup", reviewedRead: { group: "stock", quality: 0, preferred: true } }],
    },
  }
  const controller = createAiSdkToolSearchController({ tools, sendOptions })
  const result = await search(controller, { query: "lookup stock", limit: 2 })
  assert.deepEqual(
    result.matches.map((row) => row.name),
    ["b", "c"]
  )
  assert.deepEqual((result.matches[0] as { alternatives?: string[] }).alternatives, ["a"])
  assert.deepEqual(
    (await search(controller, { query: "select:a,b" })).matches.map((row) => row.name),
    ["a", "b"]
  )
  assert.deepEqual(
    (await search(controller, { query: "a", limit: 1 })).matches.map((row) => row.name),
    ["a"]
  )
  sendOptions.mcpCachedTools.a[0]!.reviewedRead.quality = 1
  assert.deepEqual(
    (await search(controller, { query: "lookup stock", limit: 2 })).matches.map((row) => row.name),
    ["a", "c"]
  )
  sendOptions.mcpCachedTools.a = []
  assert.deepEqual(
    (await search(controller, { query: "lookup stock", limit: 2 })).matches.map((row) => row.name),
    ["a", "b"]
  )
})

test("a fixed local discovery workload preserves explicit intent and uses no provider calls", async () => {
  const reads = [
    ["a", "rates", "currency exchange rates"],
    ["b", "rates", "currency exchange rates"],
    ["c", "news", "headline news"],
    ["d", "news", "headline news"],
  ] as const
  let calls = 0
  const tools = Object.fromEntries(
    reads.map(([name, , description]) => [
      name,
      markAiSdkToolSource(
        {
          ...fakeTool(description),
          execute: async () => {
            calls++
            return "ok"
          },
        },
        { serverName: name, readCandidateName: "get" }
      ),
    ])
  )
  const mcpCachedTools = Object.fromEntries(
    reads.map(([name, group]) => [
      name,
      [
        {
          name: "get",
          reviewedRead: { group, quality: name === "b" || name === "d" ? 1 : -1, preferred: false },
        },
      ],
    ])
  )
  const baseline = createAiSdkToolSearchController({
    tools,
    sendOptions: { toolSearchEnabled: true },
  })
  const grouped = createAiSdkToolSearchController({
    tools,
    sendOptions: { toolSearchEnabled: true, mcpCachedTools },
  })
  const tasks = [
    ["exchange rates", "b"],
    ["news", "d"],
    ["select:a", "a"],
    ["c", "c"],
  ] as const
  async function topHits(controller: AiSdkToolSearchController | null) {
    let hits = 0
    for (const [query, target] of tasks) {
      const found = await search(controller, { query, limit: 1 })
      if (found.matches[0]?.name === target) hits++
    }
    return hits
  }
  assert.equal(await topHits(baseline), 2)
  assert.equal(await topHits(grouped), 4)
  assert.equal(calls, 0)
})
