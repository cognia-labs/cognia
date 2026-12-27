// Cross-provider deferred tool discovery for the AI SDK dispatch path.
//
// Tiered, cache-preserving architecture:
//   1. Native direct Anthropic (`strategy: "native-anthropic"`): tags deferred
//      tools with `providerOptions.anthropic.deferLoading = true` and exposes
//      Anthropic's native BM25 tool search tool — zero `activeTools` churn.
//   2. Native direct OpenAI Responses (`strategy: "native-openai"`): tags
//      deferred tools with `providerOptions.openai.deferLoading = true` and
//      exposes OpenAI's native `tool_search` — zero `activeTools` churn.
//   3. Static-proxy mode (`strategy: "static-proxy"`, default for all other
//      AI SDK providers and capped providers): keeps the top-level `activeTools`
//      array 100% STATIC (`[...resident, ToolSearch, call_deferred_tool]`).
//      `ToolSearch` returns summaries or a single paged schema in
//      the conversation tail; `call_deferred_tool` executes the real deferred
//      tool through its validator, permission gate, hooks, and multimodal
//      `toModelOutput`. Provider KV prompt caches stay warm across every
//      discovery without ever overflowing tool caps or triggering LRU thrash.
//   4. Legacy `active-tools` mode (`strategy: "active-tools"`): retained only
//      for explicit opt-in callers.

import { asSchema, tool } from "ai"
import type { Tool, ToolSet } from "ai"
import { z } from "zod"
import { modelToolName, restoreToolName } from "../../policy/tool-catalog/model-names.ts"
import { resolveToolSearchMode, type ToolSearchOptions } from "../../policy/tool-search.ts"
import { PLUGIN_TOOLS_SERVER_NAME, splitToolName } from "../../policy/tool-catalog/names.ts"
import { BUILTIN_SERVER_NAME } from "../../policy/tool-catalog/catalog.ts"
import type { SendOptions, ReviewedReadRoute } from "../../shared/wire/inbound.ts"
import type { ConversationMessage } from "../../shared/wire/conversation.ts"

export const AI_SDK_TOOL_SEARCH_NAME = "ToolSearch"
export const AI_SDK_CALL_DEFERRED_TOOL_NAME = "call_deferred_tool"

// Order matters on capped providers. The adapters have already removed tools
// that this run cannot use. Sandbox and Code surfaces replace their local peers.
const ENHANCED_CORE = [
  "read",
  "sandbox_text_editor",
  "bash",
  "sandbox_bash",
  "run_code",
  "edit",
  "sandbox_edit",
  "write",
  "sandbox_write",
  "grep",
  "glob",
  "ask_user",
  "bash_output",
  "TodoWrite",
  "web_fetch",
  "web_search",
  "load_skill",
  "dispatch_agent",
  "prune_context",
]

/** Auto-deferral thresholds when `toolSearchMode === "auto"`. */
export const AUTO_DEFER_TOOL_COUNT_THRESHOLD = 30
/** ~10,000 estimated tokens at ~4 chars/token. */
export const AUTO_DEFER_SCHEMA_CHAR_THRESHOLD = 40_000

export type AiSdkToolSearchStrategy =
  "static-proxy" | "native-anthropic" | "native-openai" | "active-tools"

/** Where one AI SDK tool came from, for deciding whether it stays resident. */
export interface AiSdkToolSource {
  serverName?: string | undefined
  alwaysLoad?: boolean | undefined
  searchHint?: string | undefined
  /** Original name before model aliasing. Destructive tools omit this field. */
  readCandidateName?: string | undefined
}

/** The send options the controller reads. */
export interface ToolSearchSendOptions extends ToolSearchOptions {
  mcpCachedTools?: SendOptions["mcpCachedTools"]
  compaction?:
    { enabled?: boolean | undefined; maxToolResultTokens?: number | undefined } | undefined
}

export interface AiSdkToolSearchController {
  /** Active deferral strategy for this session. */
  strategy: AiSdkToolSearchStrategy
  /** Every tool plus discovery helpers, in sorted-key order. */
  tools: ToolSet
  /** Active top-level tools sent on each model step (static in static-proxy & native modes). */
  activeToolNames(): string[]
  /** Optional `prepareStep` hook (undefined for native provider deferral). */
  prepareStep?: (() => { activeTools: string[] }) | undefined
  /** Tools that start deferred (not resident), sorted; discoverable by ToolSearch. */
  deferredToolNames(): string[]
  /** Model-facing instructions naming the deferred tools, or null when none are. */
  deferredToolsPrompt(): string | null
  /** The cap on active tools (ToolSearch included), or null when uncapped. */
  maxActiveTools(): number | null
  /** Tighten the cap, demoting resident tools (and unloading discoveries in active-tools mode). */
  setMaxActiveTools(limit: number): void
  /** Restore successful discoveries without executing tools or reviving denied tools. */
  restoreConversation(messages: ConversationMessage[]): void
}

const TOOL_SOURCE = new WeakMap<object, AiSdkToolSource>()

/** Attach non-serializing discovery metadata to one AI SDK tool object. */
export function markAiSdkToolSource<T>(aiTool: T, source: AiSdkToolSource): T {
  if (aiTool && (typeof aiTool === "object" || typeof aiTool === "function")) {
    TOOL_SOURCE.set(aiTool, { ...source })
  }
  return aiTool
}

/** Read attached discovery metadata, if any. */
export function getAiSdkToolSource(aiTool: unknown): AiSdkToolSource | undefined {
  if (aiTool && (typeof aiTool === "object" || typeof aiTool === "function")) {
    return TOOL_SOURCE.get(aiTool)
  }
  return undefined
}

/** Refresh the original map before sanitizing it as a whole so aliases stay unique. */
export function replaceServerTools(tools: ToolSet, server: string, next: ToolSet) {
  const prefix = `mcp__${server}__`
  for (const [name, definition] of Object.entries(tools)) {
    const owner = getAiSdkToolSource(definition)?.serverName
    if (owner ? owner === server : name.startsWith(prefix)) delete tools[name]
  }
  for (const [name, definition] of Object.entries(next)) {
    tools[name] = markAiSdkToolSource(definition, {
      ...getAiSdkToolSource(definition),
      serverName: server,
    })
  }
}

function inferredServerName(toolName: string): string | undefined {
  const match = /^mcp__(.+?)__/.exec(toolName)
  return match?.[1]
}

// Short task phrases derived from the Chinese tool settings. Keep the index
// local to the sidecar so standalone bundles do not depend on renderer i18n.
// The actual English descriptions and tool-specific search hints stay live.
const taskPhrases: Readonly<Record<string, string>> = {
  file_hash: "文件哈希 校验和",
  file_diff: "比较文件 文件差异",
  file_info: "文件信息 元数据 文件大小",
  file_search: "查找文件 搜索文件 文件名 扩展名 find files",
  content_search: "搜索文本 搜索内容 文件内容 search text",
  file_exists: "文件是否存在 路径是否存在",
  file_append: "追加文本 追加文件",
  file_binary_write: "写入二进制文件",
  file_copy: "复制文件",
  file_rename: "重命名文件",
  file_move: "移动文件",
  directory_create: "新建目录 创建文件夹",
  directory_delete: "删除目录 删除文件夹",
  grep: "正则搜索 匹配文本",
  glob: "通配符 文件匹配",
  read: "读取文件 查看文本",
  ls: "列出目录 文件列表",
  edit: "编辑文件 替换文本",
  multi_edit: "批量替换 多处编辑",
  write: "写入文件 创建文件",
  bash: "执行命令 运行脚本",
  verification_batch: "批量验证 批量测试",
  TodoWrite: "待办清单",
  bash_output: "后台输出",
  kill_shell: "终止后台命令",
  NotebookEdit: "编辑笔记本 单元格",
  apply_patch: "应用补丁",
  TaskCreate: "创建任务",
  TaskGet: "任务详情",
  TaskList: "任务列表",
  TaskUpdate: "更新任务",
  list_shells: "后台命令列表",
  Monitor: "后台监视 等待任务",
  monitor_cancel: "取消监视",
  monitor_list: "监视列表",
  git_status: "工作区状态",
  git_diff: "工作区差异 暂存区差异",
  git_log: "近期提交",
  git_branch: "分支列表",
  git_remote: "远程仓库",
  git_tag: "标签列表",
  git_repo_inspect: "仓库信息",
  git_changes: "变更文件",
  git_history: "查看提交历史 提交记录 commit history",
  git_stage: "暂存文件",
  git_commit: "提交改动",
  list_processes: "进程列表",
  get_process: "进程详情",
  search_processes: "查找进程",
  top_memory_processes: "内存占用排名",
  check_program_allowed: "程序许可",
  get_process_manager_status: "进程管理器状态",
  get_tracked_processes: "已跟踪进程",
  start_process: "启动进程",
  terminate_process: "终止进程",
  list_env: "环境变量列表",
  get_env: "读取环境变量",
  system_info: "系统信息 硬件磁盘",
  network_info: "网络信息 代理网卡 DNS",
  current_time: "当前时间 日期时区",
  shell_execute_advanced: "执行程序",
  terminal_repl_spawn: "打开交互终端",
  terminal_repl_write: "终端输入",
  terminal_repl_read: "终端输出",
  terminal_repl_kill: "关闭终端",
  lsp_goto_definition: "代码定义 跳转到定义 go to definition",
  lsp_find_references: "查找引用",
  lsp_hover: "类型签名 悬停文档",
  lsp_document_symbols: "文档符号",
  lsp_diagnostics: "编译诊断",
  codegraph_status: "索引状态",
  codegraph_node: "索引节点",
  codegraph_callers: "调用者 谁调用",
  codegraph_callees: "被调用者",
  codegraph_impact: "影响范围",
  codegraph_files: "索引文件",
  ast_grep_search: "结构搜索 语法树搜索",
  ast_grep_replace: "结构替换 语法树重写",
  clone_dep_source: "克隆依赖源码",
  list_cloned_deps: "依赖源码列表",
  web_clone: "网页快照 克隆网页",
  web_clone_convert: "快照转换 组件提取",
  create_plan: "创建计划",
  update_plan: "修改计划 更新计划",
}

const CJK_RUN_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu

function tokenizeQueryTerms(normalized: string): string[] {
  const tokens = new Set<string>()
  for (const word of normalized.split(/[^\p{L}\p{N}_:-]+/u)) {
    if (!word) continue
    const cjkRuns = [...word.matchAll(CJK_RUN_PATTERN)].map((match) => match[0])
    if (cjkRuns.length === 0) {
      tokens.add(word)
      continue
    }
    // Keep non-CJK sub-segments (e.g. "v2订单" -> "v2" + CJK n-grams) and emit
    // character bigrams for unspaced CJK text (or single char for 1-char runs).
    for (const nonCjk of word.split(CJK_RUN_PATTERN)) {
      if (nonCjk) tokens.add(nonCjk)
    }
    for (const run of cjkRuns) {
      const chars = [...run]
      if (chars.length === 1) {
        tokens.add(chars[0]!)
      } else {
        for (let i = 0; i < chars.length - 1; i += 1) {
          tokens.add(`${chars[i]!}${chars[i + 1]!}`)
        }
      }
    }
  }
  return [...tokens]
}

function scoreCandidate(name: string, value: Tool, normalized: string, terms: string[]): number {
  const lowerName = name.toLowerCase()
  const source = getAiSdkToolSource(value)
  const phrases =
    (!source?.serverName || source.serverName === BUILTIN_SERVER_NAME) &&
    Object.hasOwn(taskPhrases, name)
      ? taskPhrases[name]!
      : ""
  const lowerDesc =
    `${value.description ?? ""} ${source?.searchHint ?? ""} ${phrases}`.toLowerCase()
  const haystack = `${lowerName} ${lowerDesc}`
  if (lowerName === normalized) return 1_000
  if (lowerName.replaceAll("_", " ") === normalized || phrases.includes(normalized)) return 900
  if (lowerName.includes(normalized)) return 500

  const phraseBonus = lowerDesc.includes(normalized) ? 150 : 0
  const hits = terms.filter((term) => haystack.includes(term))
  if (hits.length === 0) return phraseBonus
  const nameHits = hits.filter((term) => lowerName.includes(term)).length
  return phraseBonus + hits.length * 20 + nameHits * 10 + (hits.length === terms.length ? 100 : 0)
}

/**
 * Discovery slots kept free under a cap, so a session whose resident tools
 * alone would fill it can still load a tool on demand.
 */
function discoveryHeadroom(cap: number): number {
  return Math.min(8, Math.floor((cap - 1) / 2))
}

interface SearchMatch {
  name: string
  description: string
  alternatives?: string[]
}

function searchCandidates(
  tools: ToolSet,
  query: string,
  limit: number,
  cached: SendOptions["mcpCachedTools"]
): SearchMatch[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return []
  const terms = tokenizeQueryTerms(normalized)
  // The Host refreshes quality and eligibility each turn. Resolve by the
  // source name so aliases and a retained transport never freeze old hints.
  const routes = new Map<string, Map<string, ReviewedReadRoute>>()
  for (const [server, entries] of Object.entries(cached ?? {})) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      if (!entry?.reviewedRead || entry.annotations?.destructiveHint) continue
      const byName = routes.get(server) ?? new Map<string, ReviewedReadRoute>()
      byName.set(entry.name, entry.reviewedRead)
      routes.set(server, byName)
    }
  }
  function routeFor(value: Tool) {
    const source = getAiSdkToolSource(value)
    return source?.serverName && source.readCandidateName
      ? routes.get(source.serverName)?.get(source.readCandidateName)
      : undefined
  }
  const candidates = Object.entries(tools)
    .filter(([name]) => name !== AI_SDK_TOOL_SEARCH_NAME && name !== AI_SDK_CALL_DEFERRED_TOOL_NAME)
    .map(([name, value]) => ({
      name,
      description: String(value?.description ?? ""),
      score: scoreCandidate(name, value, normalized, terms),
      route: routeFor(value),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
  // Preserve each group's best lexical position. Within a group exact names
  // win, then the Host's reliability bucket and provider preference.
  const grouped = new Map<string, typeof candidates>()
  const rows: (typeof candidates)[] = []
  for (const candidate of candidates) {
    const group = candidate.route?.group
    const seen = group && grouped.get(group)
    if (seen) {
      seen.push(candidate)
    } else if (rows.length < limit) {
      const row = [candidate]
      rows.push(row)
      if (group) grouped.set(group, row)
    }
  }
  return rows.map((row) => {
    row.sort(
      (left, right) =>
        Number(right.name.toLowerCase() === normalized) -
          Number(left.name.toLowerCase() === normalized) ||
        (right.route?.quality ?? 0) - (left.route?.quality ?? 0) ||
        Number(Boolean(right.route?.preferred)) - Number(Boolean(left.route?.preferred))
    )
    const { name, description } = row[0]!
    return {
      name,
      description,
      ...(row.length > 1 ? { alternatives: row.slice(1, 4).map((tool) => tool.name) } : {}),
    }
  })
}

async function resolveJsonSchema(value: unknown): Promise<Record<string, unknown>> {
  const definition = value as { inputSchema?: unknown } | undefined
  if (definition?.inputSchema === undefined) return { type: "object", properties: {} }
  try {
    const resolved = await asSchema(definition.inputSchema as Parameters<typeof asSchema>[0])
      .jsonSchema
    return resolved && typeof resolved === "object"
      ? (resolved as Record<string, unknown>)
      : { type: "object", properties: {} }
  } catch {
    return { type: "object", properties: {} }
  }
}

/**
 * Serialized size of one tool definition the way a provider request carries
 * it (name, description, JSON Schema), or null when its schema cannot be
 * rendered.
 */
export async function definitionSize(name: string, value: unknown): Promise<number | null> {
  const definition = value as { description?: unknown; inputSchema?: unknown } | undefined
  try {
    const schema =
      definition?.inputSchema === undefined
        ? {}
        : await asSchema(definition.inputSchema as Parameters<typeof asSchema>[0]).jsonSchema
    return JSON.stringify({
      name,
      description: String(definition?.description ?? ""),
      input_schema: schema,
    }).length
  } catch {
    return null
  }
}

/**
 * Whether `"auto"` mode should activate deferred loading for this tool map:
 * true when tool count exceeds 30 OR total serialized tool schema size exceeds
 * ~10,000 estimated tokens (40,000 chars).
 */
export async function shouldAutoDeferTools(tools: ToolSet | null | undefined): Promise<boolean> {
  if (!tools) return false
  const entries = Object.entries(tools)
  if (entries.length > AUTO_DEFER_TOOL_COUNT_THRESHOLD) return true
  let totalChars = 0
  for (const [name, value] of entries) {
    const size = await definitionSize(name, value)
    if (size !== null) {
      totalChars += size
      if (totalChars > AUTO_DEFER_SCHEMA_CHAR_THRESHOLD) return true
    }
  }
  return false
}

/**
 * Whether deferring the controller's tools makes each request smaller (T04).
 * Deferral removes the deferred tools' definitions and adds ToolSearch's own
 * definition (and `call_deferred_tool` in static-proxy mode) plus the system
 * message naming every deferred tool, so a small catalog of small schemas costs
 * more deferred than inline.
 */
export async function deferralPaysOff(controller: AiSdkToolSearchController): Promise<boolean> {
  const deferred = controller.deferredToolNames()
  if (deferred.length === 0) return false
  let overhead =
    ((await definitionSize(AI_SDK_TOOL_SEARCH_NAME, controller.tools[AI_SDK_TOOL_SEARCH_NAME])) ??
      0) + (controller.deferredToolsPrompt()?.length ?? 0)
  if (controller.tools[AI_SDK_CALL_DEFERRED_TOOL_NAME]) {
    overhead +=
      (await definitionSize(
        AI_SDK_CALL_DEFERRED_TOOL_NAME,
        controller.tools[AI_SDK_CALL_DEFERRED_TOOL_NAME]
      )) ?? 0
  }
  let saved = 0
  for (const name of deferred) {
    const size = await definitionSize(name, controller.tools[name])
    if (size === null) return true
    saved += size
    if (saved > overhead) return true
  }
  return false
}

/** Whether a restored conversation already holds a ToolSearch or call_deferred_tool result. */
export function conversationUsedToolSearch(messages: readonly ConversationMessage[]): boolean {
  return messages.some(
    (message) =>
      message.role === "tool" &&
      Array.isArray(message.content) &&
      message.content.some(
        (part) =>
          part.type === "tool-result" &&
          (part.toolName === AI_SDK_TOOL_SEARCH_NAME ||
            part.toolName === AI_SDK_CALL_DEFERRED_TOOL_NAME)
      )
  )
}

interface DeferredProxyEnvelope {
  __cogniaDeferredProxyResult: true
  targetToolName: string
  output: unknown
}

export function isDeferredProxyEnvelope(value: unknown): value is DeferredProxyEnvelope {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as Partial<DeferredProxyEnvelope>).__cogniaDeferredProxyResult === true &&
    typeof (value as Partial<DeferredProxyEnvelope>).targetToolName === "string" &&
    Object.hasOwn(value, "output")
  )
}

/**
 * Build one session-scoped ToolSearch controller, or null when the send has
 * not enabled deferred tool loading and `force` is not set.
 */
export function createAiSdkToolSearchController({
  tools,
  sendOptions = {},
  toolNameAliases = undefined,
  force = false,
  maxActiveTools = null,
  residentTools = [],
  phaseControl,
  strategy = "static-proxy",
  nativeToolSearch = undefined,
  onWarning,
}: {
  tools?: ToolSet | null | undefined
  sendOptions?: ToolSearchSendOptions
  /** Model-facing name → cognia name, for tools renamed for the provider. */
  toolNameAliases?: ReadonlyMap<string, string> | null | undefined
  /** Build even though the send did not explicitly set `toolSearchEnabled: true`. */
  force?: boolean
  /** Most tools one request may carry, ToolSearch included; null for no cap. */
  maxActiveTools?: number | null
  /**
   * Tools to keep resident after the always-load ones, in priority order. A
   * cap that cannot hold every resident tool drops the end of this list first.
   */
  residentTools?: Iterable<string>
  /** The runtime's active phase transition must precede any optional pins. */
  phaseControl?: string | undefined
  /** Deferral strategy: defaults to cache-preserving `"static-proxy"`. */
  strategy?: AiSdkToolSearchStrategy
  /** Provider-native toolSearch tool instance when using `"native-anthropic"` or `"native-openai"`. */
  nativeToolSearch?: Tool | undefined
  onWarning?: ((message: string) => void) | undefined
}): AiSdkToolSearchController | null {
  if (resolveToolSearchMode(sendOptions) !== "on" && !force) return null
  // Native strategies require the caller to supply the provider-native tool;
  // fall back safely to static-proxy if absent.
  const effectiveStrategy: AiSdkToolSearchStrategy =
    (strategy === "native-anthropic" || strategy === "native-openai") &&
    (!nativeToolSearch ||
      (maxActiveTools !== null && Object.keys(tools ?? {}).length + 1 > maxActiveTools))
      ? "static-proxy"
      : strategy

  const aliases: ReadonlyMap<string, string> =
    toolNameAliases instanceof Map ? toolNameAliases : new Map()

  const available: ToolSet = { ...(tools ?? {}) }
  delete available[AI_SDK_TOOL_SEARCH_NAME]
  delete available[AI_SDK_CALL_DEFERRED_TOOL_NAME]

  const minimal = sendOptions.engineMode === "minimal"
  const enhanced =
    sendOptions.engineMode === "enhanced" && resolveToolSearchMode(sendOptions, "auto") !== "off"
  const alwaysLoadServers = new Set<string>(
    !minimal && Array.isArray(sendOptions.alwaysLoadServers) ? sendOptions.alwaysLoadServers : []
  )
  const alwaysLoadTools = new Set<string>(
    !minimal && Array.isArray(sendOptions.alwaysLoadTools) ? sendOptions.alwaysLoadTools : []
  )
  const availableNames = Object.keys(available).sort()
  const candidates = new Map<string, string[]>()
  for (const name of availableNames) {
    const original = restoreToolName(aliases, name)
    const bare = original.startsWith("mcp__") ? splitToolName(original).bare : original
    if (alwaysLoadTools.has(bare)) candidates.set(bare, [...(candidates.get(bare) ?? []), original])
  }
  for (const [bare, names] of candidates) {
    if (names.length === 1) alwaysLoadTools.add(names[0]!)
    else {
      alwaysLoadTools.delete(bare)
      onWarning?.(`Ambiguous alwaysLoadTools entry "${bare}". Use one of ${names.join(", ")}.`)
    }
  }

  // Resident candidates in priority order: always-load tools first, then the
  // caller's resident list. Under a cap only a prefix of this stays resident.
  // Minimal pins are an exact list of local L1 names from the Host. Never
  // expand a pin to a similarly named external MCP tool, even if L1 is absent.
  let resident = new Set<string>()
  const hasControl = phaseControl !== undefined && Object.hasOwn(available, phaseControl)
  if (hasControl) resident.add(phaseControl)
  if (minimal || enhanced) {
    const requested: string[] = minimal
      ? Array.isArray(sendOptions.alwaysLoadTools)
        ? sendOptions.alwaysLoadTools
        : []
      : ENHANCED_CORE
    const candidates =
      sendOptions.permissionMode === "plan" ? ["exit_plan_mode", ...requested] : requested
    for (const name of candidates) {
      if (typeof name !== "string" || !Object.hasOwn(available, name) || name.startsWith("mcp__"))
        continue
      const server = getAiSdkToolSource(available[name])?.serverName
      if (!server || server === BUILTIN_SERVER_NAME || server === PLUGIN_TOOLS_SERVER_NAME) {
        resident.add(name)
      }
    }
  }
  for (const name of availableNames) {
    if (minimal || resident.has(name)) continue
    const value = available[name]!
    const restored = restoreToolName(aliases, name)
    const source = TOOL_SOURCE.get(value) ?? {
      serverName: inferredServerName(restored) ?? inferredServerName(name),
    }
    if (
      (!enhanced && source.alwaysLoad === true) ||
      (source.serverName && alwaysLoadServers.has(source.serverName)) ||
      alwaysLoadTools.has(name) ||
      alwaysLoadTools.has(restored) ||
      (source.serverName &&
        !restored.startsWith("mcp__") &&
        alwaysLoadTools.has(`mcp__${source.serverName}__${restored}`))
    ) {
      resident.add(name)
    }
  }
  const extraResident = new Set<string>()
  for (const requested of minimal || enhanced ? [] : residentTools) {
    const name = Object.hasOwn(available, requested) ? requested : modelToolName(aliases, requested)
    if (Object.hasOwn(available, name) && !resident.has(name)) extraResident.add(name)
  }
  for (const name of extraResident) resident.add(name)
  const residentOrder = [...resident]

  let cap: number | null = null
  // Tracked discoveries (used for `active-tools` mode and introspection).
  const discovered: string[] = []

  // A two-slot deployment can keep the phase tool alongside the combined
  // discovery/invocation helper. With one slot that helper also handles it.
  const combinedHelper = () =>
    effectiveStrategy === "static-proxy" && (cap === 1 || (cap === 2 && hasControl))

  const helperSlotCount = () => {
    if (combinedHelper()) return 1
    if (effectiveStrategy === "static-proxy") {
      return (cap !== null && resident.size + 1 > cap) || resident.size < availableNames.length
        ? 2
        : 1
    }
    return 1
  }

  const applyCap = (): string[] => {
    if (cap === null) return []
    const helpers = helperSlotCount()
    if (effectiveStrategy === "static-proxy") {
      const residentCap = cap <= helpers ? 0 : Math.max(0, cap - helpers)
      if (resident.size > residentCap) resident = new Set(residentOrder.slice(0, residentCap))
      return []
    }
    const residentCap = cap <= 1 ? 0 : Math.max(0, cap - 1 - discoveryHeadroom(cap))
    if (effectiveStrategy === "native-anthropic" || effectiveStrategy === "native-openai") return []
    if (resident.size > residentCap) resident = new Set(residentOrder.slice(0, residentCap))
    const unloaded: string[] = []
    const maxDiscovered = cap === 1 ? 1 : Math.max(0, cap - 1 - resident.size)
    while (discovered.length > maxDiscovered) {
      unloaded.push(discovered.shift()!)
    }
    return unloaded
  }
  const setCap = (limit: number | null) => {
    if (limit === null) return
    const next = Math.max(1, Math.floor(limit))
    cap = cap === null ? next : Math.min(cap, next)
    applyCap()
  }
  setCap(maxActiveTools)

  function tighten(this: AiSdkToolSearchController, limit: number) {
    setCap(limit)
    // Native providers count every definition. A single slot also needs a
    // combined schema, so changing this boundary requires new helper objects.
    if (
      (effectiveStrategy.startsWith("native-") &&
        cap !== null &&
        this.activeToolNames().length > cap) ||
      (combinedHelper() && !singleSlot)
    ) {
      Object.assign(
        this,
        createAiSdkToolSearchController({
          tools: available,
          sendOptions,
          force: true,
          toolNameAliases: aliases,
          maxActiveTools: cap,
          residentTools: extraResident,
          phaseControl,
          onWarning,
        })
      )
    }
  }

  const deferredToolNames = () => availableNames.filter((name) => !resident.has(name))

  // ── Tier 1 & 2: Native Provider Deferral (`@ai-sdk/anthropic` / `@ai-sdk/openai`) ──
  if (effectiveStrategy === "native-anthropic" || effectiveStrategy === "native-openai") {
    const providerKey = effectiveStrategy === "native-anthropic" ? "anthropic" : "openai"
    const nativeTools: ToolSet = {}
    for (const name of availableNames) {
      const base = available[name]!
      if (resident.has(name)) {
        nativeTools[name] = base
      } else {
        const existingOpts =
          (base as { providerOptions?: Record<string, Record<string, unknown>> }).providerOptions ??
          {}
        nativeTools[name] = {
          ...base,
          providerOptions: {
            ...existingOpts,
            [providerKey]: {
              ...(existingOpts[providerKey] ?? {}),
              deferLoading: true,
            },
          },
        } as Tool
      }
    }
    const searchName = "tool_search"
    const sortedNative = Object.fromEntries(
      [[searchName, nativeToolSearch!], ...Object.entries(nativeTools)].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      )
    )
    return {
      strategy: effectiveStrategy,
      tools: sortedNative,
      activeToolNames: () => Object.keys(sortedNative),
      prepareStep: undefined,
      deferredToolNames,
      deferredToolsPrompt: () => null,
      maxActiveTools: () => cap,
      setMaxActiveTools: tighten,
      restoreConversation: () => {},
    }
  }

  // ── Tier 3 (default): Static-Proxy Mode & Legacy Active-Tools Mode ────────
  const singleSlot = combinedHelper()
  const invokeVia = singleSlot ? AI_SDK_TOOL_SEARCH_NAME : AI_SDK_CALL_DEFERRED_TOOL_NAME
  const configuredTokens =
    sendOptions.compaction?.enabled === false ? 0 : sendOptions.compaction?.maxToolResultTokens
  // Keep enough room for a schema cursor and invocation route even when
  // discovery is the only available slot. Match the archive's byte floor.
  const maxBytes =
    typeof configuredTokens === "number" &&
    Number.isFinite(configuredTokens) &&
    configuredTokens > 0
      ? Math.max(256, Math.floor(configuredTokens * 4))
      : 16_000
  const fits = (value: string) => Buffer.byteLength(value) <= maxBytes
  const searchInput = z.object({
    query: z
      .string()
      .min(1)
      .describe('Capability query or exact selector such as "select:write,git_commit".'),
    limit: z
      .number()
      .int()
      .min(1)
      .max(8)
      .optional()
      .describe("Maximum matches to return (default 5, max 8)."),
    schemaOffset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe("Resume a single schema at nextSchemaOffset."),
  })
  const searchTool = tool({
    description:
      effectiveStrategy === "static-proxy"
        ? `Search tools by capability or "select:<name>[,<name>]". Multiple matches return summaries. Request one name for its inputSchema, joining schemaFragment pages using nextSchemaOffset. Repeat select with remaining names. Invoke via ${invokeVia} with tool_name and arguments.`
        : "Search tools that are available to this Agent session but deferred from the current prompt. Calling ToolSearch activates the returned tools for later steps in this session. Use select:<tool_name>[,<tool_name>] for exact activation, or a short capability query for ranked discovery.",
    inputSchema: searchInput,
    execute: async ({ query, limit = 5, schemaOffset = 0 }) => {
      const exact = /^select\s*:/i.test(query)
      let rawMatches: SearchMatch[]
      let missing: string[] = []
      let remaining: string[] = []
      if (exact) {
        const requested = [
          ...new Set(
            query
              .replace(/^select\s*:/i, "")
              .split(/[\s,]+/)
              .map((name) => name.trim())
              .filter(Boolean)
              .map((name) => (Object.hasOwn(available, name) ? name : modelToolName(aliases, name)))
          ),
        ]
        const found = requested.filter((name) => Object.hasOwn(available, name))
        remaining = found.slice(limit)
        rawMatches = found
          .slice(0, limit)
          .map((name) => ({ name, description: String(available[name]?.description ?? "") }))
        missing = requested.filter((name) => !Object.hasOwn(available, name))
      } else {
        rawMatches = searchCandidates(available, query, limit, sendOptions.mcpCachedTools)
      }

      if (effectiveStrategy === "static-proxy") {
        const matches = rawMatches.map(({ description, ...entry }) => ({
          ...entry,
          description: description.slice(0, 180),
        }))
        const names = matches.map((m) => m.name)
        const result = {
          query,
          matches,
          activated: names,
          invokeVia,
          ...(missing.length ? { missing } : {}),
          ...(remaining.length ? { remaining } : {}),
        }
        const compact = {
          ...result,
          query: undefined,
          matches: matches.map(({ name, alternatives }) => ({ name, alternatives })),
        }
        // Discard descriptions first. If even the compact form cannot fit,
        // trim optional alternatives from the lowest-ranked matches first.
        const trimAlternative = () => {
          const entry = compact.matches.findLast((match) => match.alternatives?.length)
          if (!entry?.alternatives) return false
          entry.alternatives =
            entry.alternatives.length === 1 ? undefined : entry.alternatives.slice(0, -1)
          return true
        }
        if (matches.length === 1) {
          const entry = matches[0]!
          const inputSchema = await resolveJsonSchema(available[entry.name])
          if (!schemaOffset) {
            const full = JSON.stringify({ ...result, matches: [{ ...entry, inputSchema }] })
            if (fits(full)) return full
          }
          const schema = JSON.stringify(inputSchema)
          if (schemaOffset >= schema.length || /[\uDC00-\uDFFF]/.test(schema[schemaOffset]!)) {
            return JSON.stringify({
              error: "Invalid schemaOffset. Restart the schema at offset 0.",
            })
          }
          // Size the final JSON, since quotes and control characters expand.
          const page = (end: number) =>
            JSON.stringify({
              ...compact,
              schemaFragment: schema.slice(schemaOffset, end),
              ...(end < schema.length ? { nextSchemaOffset: end } : {}),
            })
          do {
            let low = schemaOffset,
              high = Math.min(schema.length, schemaOffset + maxBytes)
            const rest = page(high)
            if (fits(rest)) return rest
            while (low < high) {
              const mid = Math.ceil((low + high) / 2)
              if (fits(page(mid))) low = mid
              else high = mid - 1
            }
            if (/[\uDC00-\uDFFF]/.test(schema[low]!)) low--
            if (low > schemaOffset) return page(low)
          } while (trimAlternative())
        } else {
          const summary = JSON.stringify(result)
          if (fits(summary)) return summary
          do {
            const brief = JSON.stringify(compact)
            if (fits(brief)) return brief
          } while (trimAlternative())
        }
        return JSON.stringify({
          error: "Request one tool name with select:<name> within this result budget.",
        })
      }
      const matches = rawMatches
      const requested = matches.map((entry) => entry.name)
      const previouslyActive = new Set(discovered)
      for (const name of [...requested].reverse()) {
        if (resident.has(name)) continue
        const at = discovered.indexOf(name)
        if (at >= 0) discovered.splice(at, 1)
        discovered.push(name)
      }
      const evicted = applyCap()
      const unloaded = evicted.filter((name) => previouslyActive.has(name))
      const activated = requested.filter((name) => resident.has(name) || discovered.includes(name))
      return JSON.stringify({
        query,
        matches,
        activated,
        ...(remaining.length ? { remaining } : {}),
        ...(missing.length ? { missing } : {}),
        ...(unloaded.length ? { unloaded: unloaded.sort() } : {}),
      })
    },
  })

  const invokeInput = z.object({
    tool_name: z.string().min(1).describe("Exact name of the deferred tool to invoke."),
    arguments: z
      .record(z.string(), z.unknown())
      .default({})
      .describe("Arguments object matching the target tool's inputSchema."),
  })
  const callDeferredTool =
    effectiveStrategy === "static-proxy"
      ? tool({
          description: `Invoke a deferred tool discovered via ${AI_SDK_TOOL_SEARCH_NAME}. Pass the exact tool_name and its JSON arguments object matching the inputSchema returned by ${AI_SDK_TOOL_SEARCH_NAME}.`,
          inputSchema: invokeInput,
          execute: async ({ tool_name, arguments: args }, options) => {
            const resolvedName = Object.hasOwn(available, tool_name)
              ? tool_name
              : modelToolName(aliases, tool_name)
            const target = Object.hasOwn(available, resolvedName)
              ? available[resolvedName]
              : undefined
            if (!target || typeof target.execute !== "function") {
              throw new Error(
                `Deferred tool "${tool_name}" is not available in this session. Call ${AI_SDK_TOOL_SEARCH_NAME} to inspect permitted tools.`
              )
            }
            const output = await target.execute(args ?? {}, options)
            if (typeof target.toModelOutput === "function") {
              const envelope: DeferredProxyEnvelope = {
                __cogniaDeferredProxyResult: true,
                targetToolName: resolvedName,
                output,
              }
              return envelope
            }
            return output
          },
          toModelOutput: ({ toolCallId, input, output }) => {
            if (isDeferredProxyEnvelope(output)) {
              const target = available[output.targetToolName]
              if (target && typeof target.toModelOutput === "function") {
                return target.toModelOutput({
                  toolCallId,
                  input: (input as { arguments?: unknown } | undefined)?.arguments ?? {},
                  output: output.output,
                } as never)
              }
              return {
                type: "text" as const,
                value:
                  typeof output.output === "string"
                    ? output.output
                    : JSON.stringify(output.output ?? null),
              }
            }
            return {
              type: "text" as const,
              value: typeof output === "string" ? output : JSON.stringify(output ?? null),
            }
          },
        })
      : undefined

  const discoveryTool =
    singleSlot && callDeferredTool
      ? tool({
          description: searchTool.description!,
          inputSchema: z.object({
            ...searchInput.shape,
            query: z.string().min(1).optional(),
            ...invokeInput.shape,
            tool_name: z.string().min(1).optional(),
          }),
          execute: async (input, context) => {
            if (input.tool_name)
              return callDeferredTool.execute!({ ...input, tool_name: input.tool_name }, context)
            if (!input.query)
              throw new Error("Provide query to search or tool_name to invoke a tool.")
            return searchTool.execute!({ ...input, query: input.query }, context)
          },
          toModelOutput: ({ toolCallId, input, output }) =>
            callDeferredTool.toModelOutput!({ toolCallId, input, output } as never),
        })
      : searchTool
  const allTools: ToolSet = Object.fromEntries(
    [
      [AI_SDK_TOOL_SEARCH_NAME, discoveryTool],
      ...(callDeferredTool ? [[AI_SDK_CALL_DEFERRED_TOOL_NAME, callDeferredTool]] : []),
      ...Object.entries(available),
    ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  )

  const allNames = Object.keys(allTools)
  const activeToolNames = () => {
    if (effectiveStrategy === "static-proxy") {
      const hasDeferred = resident.size < availableNames.length
      const includeProxy = hasDeferred && !singleSlot
      const keepToolSearch = cap !== 1 || resident.size === 0
      return allNames.filter(
        (name) =>
          (name === AI_SDK_TOOL_SEARCH_NAME && keepToolSearch) ||
          (name === AI_SDK_CALL_DEFERRED_TOOL_NAME && includeProxy) ||
          resident.has(name)
      )
    }
    const keepToolSearch = cap !== 1 || (resident.size === 0 && discovered.length === 0)
    return allNames.filter(
      (name) =>
        (name === AI_SDK_TOOL_SEARCH_NAME && keepToolSearch) ||
        resident.has(name) ||
        discovered.includes(name)
    )
  }

  return {
    strategy: effectiveStrategy,
    tools: allTools,
    restoreConversation(messages) {
      discovered.length = 0
      for (const message of messages) {
        if (message.role !== "tool" || !Array.isArray(message.content)) continue
        for (const part of message.content) {
          if (part.type !== "tool-result" || part.toolName !== AI_SDK_TOOL_SEARCH_NAME) continue
          if (part.output.type !== "text") continue
          let result: { activated?: unknown; unloaded?: unknown }
          try {
            result = JSON.parse(part.output.value)
          } catch {
            continue
          }
          if (!result || !Array.isArray(result.activated)) continue
          for (const requested of result.activated) {
            if (typeof requested !== "string") continue
            const name = Object.hasOwn(available, requested)
              ? requested
              : modelToolName(aliases, requested)
            if (!Object.hasOwn(available, name) || resident.has(name)) continue
            const at = discovered.indexOf(name)
            if (at >= 0) discovered.splice(at, 1)
            discovered.push(name)
          }
          if (Array.isArray(result.unloaded)) {
            for (const name of result.unloaded) {
              const at = discovered.indexOf(name)
              if (at >= 0) discovered.splice(at, 1)
            }
          }
          applyCap()
        }
      }
    },
    activeToolNames,
    prepareStep: () => ({ activeTools: activeToolNames() }),
    deferredToolNames,
    deferredToolsPrompt: () => {
      // The helper's own description explains lookup. Printing a full catalog
      // here would charge a growing prefix for every enabled MCP server.
      if (minimal) return null
      const names = deferredToolNames()
      if (names.length === 0) return null
      const why =
        cap === null
          ? "Some tools are not loaded into this conversation up front."
          : `This provider accepts at most ${cap} tool definitions per request, so some tools are not loaded up front.`
      const how =
        effectiveStrategy === "static-proxy"
          ? `Before calling one of them, inspect its schema with ${AI_SDK_TOOL_SEARCH_NAME} using "select:<name>" or a short capability query, then invoke it via ${invokeVia}({ tool_name, arguments }).`
          : `Before calling one of them, load it with ${AI_SDK_TOOL_SEARCH_NAME} using "select:<name>[,<name>]", or search by capability with a short query.`
      return [
        why,
        how,
        `Tools available through ${AI_SDK_TOOL_SEARCH_NAME}: ${names.join(", ")}.`,
      ].join(" ")
    },
    maxActiveTools: () => cap,
    setMaxActiveTools: tighten,
  }
}
