import { test } from "node:test"
import assert from "node:assert/strict"

import data from "../../../../lib/settings/builtin-tools-data.json" with { type: "json" }
import { createBgShellRegistry } from "../state/background-shells.ts"
import { createReadTracker } from "../state/read-tracker.ts"
import { createSessionTaskStore } from "../state/tasks.ts"
import { createAiSdkToolSearchController } from "./ai-sdk-tool-search.ts"
import { buildAiSdkTools } from "./ai-sdk.ts"
import { createToolRanker, type RankedTool } from "./tool-search-ranking.ts"

const ITEMS: RankedTool[] = [
  { name: "delete_item", description: "Delete an item from the store" },
  { name: "create_item", description: "Create an item in the store" },
  { name: "get_item", description: "Get one item with its properties" },
  { name: "list_items", description: "List the items in the store" },
  { name: "weather", description: "Forecast for a city" },
]

test("a request to read puts reading tools first, and one to change puts the changing tool first", () => {
  const rank = createToolRanker(ITEMS)
  for (const query of ["show the item properties", "view item", "查看 item"]) {
    const ranked = rank(query)
    assert.equal(ranked[0], "get_item", query)
    assert.ok(ranked.indexOf("list_items") < ranked.indexOf("delete_item"), query)
  }
  assert.equal(rank("列出 item")[0], "list_items")
  assert.equal(rank("删除 item")[0], "delete_item")
  assert.equal(rank("remove an item")[0], "delete_item")
  assert.equal(rank("新建一个 item")[0], "create_item")
  assert.ok(!rank("查看 item").includes("weather"), "an unrelated tool is no match")
})

test("what the owner declares outranks the verb in the name", () => {
  const [plain, declared] = [undefined, true].map((readOnly) =>
    createToolRanker([
      { name: "run_report", description: "Report on sales", readOnly },
      { name: "sales_summary", description: "Report", readOnly: true },
    ])("show sales report")
  )
  assert.equal(plain![0], "sales_summary")
  assert.equal(declared![0], "run_report")
})

test("an exact name wins outright and the order never depends on the catalog's", () => {
  const forward = createToolRanker(ITEMS)
  const backward = createToolRanker([...ITEMS].reverse())
  assert.equal(forward("delete_item")[0], "delete_item")
  for (const query of ["item", "store", "查看 item", "delete item"])
    assert.deepEqual(forward(query), backward(query), query)
  assert.deepEqual(forward("  "), [])
  assert.deepEqual(forward("qqqq"), [])
})

test("a built-in tool is found by what it does, in Chinese and English", async () => {
  const tools = buildAiSdkTools({
    sessionId: "ranking",
    sendOptions: {
      cwd: process.cwd(),
      provider: "openai",
      model: "gpt-5",
      builtinTools: Object.fromEntries(data.categories.map(({ id }) => [id, true])),
    },
    readTracker: createReadTracker(),
    bgShells: createBgShellRegistry(),
    taskStore: createSessionTaskStore(),
    lspResolver: {},
    codeGraphResolver: {},
    pendingApprovals: new Map(),
    pendingPluginToolCalls: new Map(),
    emit: () => {},
  } as never)
  const controller = createAiSdkToolSearchController({ tools, force: true })!
  const first = async (query: string) => {
    const raw = await controller.tools.ToolSearch!.execute!({ query } as never, {
      toolCallId: "q",
      messages: [],
      context: undefined,
    })
    return (JSON.parse(String(raw)) as { matches: { name: string }[] }).matches[0]?.name
  }
  const tasks: Record<string, readonly string[]> = {
    file_info: ["查看文件属性", "show file metadata", "文件有多大"],
    ls: ["显示隐藏文件和文件夹", "display hidden files in a folder", "what folders are here"],
    git_changes: ["刚刚改了哪些文件"],
    "git_history|git_log": ["看下最近的提交记录", "查看提交历史"],
    top_memory_processes: ["哪几个程序最占内存"],
    lsp_find_references: ["找出这个函数的所有引用", "find references"],
    file_hash: ["计算文件校验和", "checksum of a file"],
    current_time: ["查看当前时间", "what time is it now"],
    list_shells: ["列出后台任务"],
    search_processes: ["search processes"],
    codegraph_callers: ["谁调用了这个方法", "who calls this function"],
    directory_delete: ["删掉这个文件夹", "remove a folder"],
    directory_create: ["新建一个文件夹"],
    file_rename: ["把文件改个名字", "rename file"],
    git_commit: ["提交暂存的改动"],
    kill_shell: ["停止后台命令"],
  }
  for (const [names, queries] of Object.entries(tasks))
    for (const query of queries) {
      const found = await first(query)
      assert.ok(names.split("|").includes(found!), `${query}: ${found}, not ${names}`)
    }
})
