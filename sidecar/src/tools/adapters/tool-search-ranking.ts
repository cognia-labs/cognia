// Lexical ranking behind ToolSearch. Deterministic and local: no model call,
// so one catalog and one query always give one order.
//
// Queries and tool texts are reduced to the same terms before they are
// compared. A word the lexicon knows becomes its concept, which is what lets
// "显示隐藏文件和文件夹" reach `ls` and a tool described only in English; any
// other word stays as it is, and unknown Chinese text becomes character pairs.
// A term counts by how few tools carry it and by where a tool carries it.

/** What ranking reads of one tool. */
export interface RankedTool {
  name: string
  description: string
  /** Extra text a tool is indexed under, never shown to the model. */
  hints?: string | undefined
  /** Whether a call only reads, when its owner declares it. */
  readOnly?: boolean | undefined
}

/**
 * Concepts as the words that name them, English in the singular. The groups
 * below decide which ones state an action.
 */
const CONCEPTS: Readonly<Record<string, string>> = {
  list: "list ls enumerate 列出 列举 列表 清单 哪些 有哪些 有什么",
  show: "show view display get read fetch retrieve inspect describe report 查看 看看 看下 看一下 显示 展示 读取 获取 查一下",
  check: "check verify 检查 确认",
  search: "search find lookup locate query 搜索 查找 查询 检索 寻找 找出 找到 找",
  compare: "compare diff difference 比较 对比 差异 区别 不同",
  question: "what which who where why 什么 哪个 哪几个 谁 多少 几个 是否 有没有 吗 为什么",
  create: "create make add 创建 新建 新增 添加 建立",
  write: "write save append 写入 保存 追加",
  edit: "edit update modify change set 编辑 修改 更新 设置 改",
  rename: "rename 重命名 改名 改个名 改名字 改个名字",
  move: "move 移动 移到",
  copy: "copy duplicate 复制 拷贝",
  replace: "replace rewrite refactor 替换 重写",
  delete: "delete remove trash erase clear 删除 删掉 删 移除 清除 清空",
  run: "run execute launch start spawn 运行 执行 启动",
  stop: "stop kill terminate cancel abort close 停止 终止 结束 取消 关闭 杀掉 中止",
  send: "send post publish reply share 发送 发布 回复 分享 发消息 发一条",
  merge: "merge 合并",

  // Results and states, which a request to read something often names.
  changed: "change changed changes modified diff 变更 改动 更改 变化 改了 改过",
  running: "running 正在运行 运行中 在运行",
  commit: "commit 提交",
  clone: "clone cloned 克隆",
  staged: "stage staged 暂存 暂存区",
  history: "history log record 历史 记录 日志",
  recent: "recent latest last 最近 近期 最新 刚刚 刚才",
  current: "current now active 当前 现在 目前 正在",
  hidden: "hidden dotfile 隐藏",
  exist: "exist 存在",
  rank: "top rank ranked most highest 排名 最多 最占 最高 占用",
  size: "size big large 大小 多大",
  free: "free available 空闲 有空",
  impact: "impact affect reach 影响",
  allowed: "allow allowed allowlist permission 允许 许可 权限",

  file: "file 文件",
  directory: "directory folder dir 目录 文件夹",
  metadata:
    "metadata info information attribute property detail 信息 属性 元数据 详情 详细 修改时间",
  text: "text content string 文本 内容 文字",
  hash: "hash checksum digest 哈希 校验和 校验码",
  process: "process program 进程 程序",
  memory: "memory ram 内存",
  disk: "disk storage 磁盘 硬盘",
  system: "system host machine platform 系统 本机 电脑",
  environment: "env environment 环境 环境变量",
  network: "network 网络",
  proxy: "proxy 代理",
  time: "time date clock when 时间 日期 几点 时候 修改时间",
  background: "background 后台",
  task: "task todo job 任务 待办 作业",
  shell: "shell command terminal 命令 终端 命令行",
  output: "output 输出",
  monitor: "monitor watch 监视 监控 监听",
  plan: "plan 计划 方案",
  code: "code source 代码 源码",
  symbol: "symbol function method variable 符号 函数 方法 变量",
  definition: "definition define defined 定义",
  reference: "reference usage 引用 用法",
  caller: "caller call 调用 调用者",
  type: "type signature 类型 签名",
  diagnostic: "diagnostic error warning 报错 错误 警告 诊断",
  dependency: "dependency dep package library 依赖",
  repository: "repository repo 仓库 代码库",
  branch: "branch 分支",
  tag: "tag label 标签",
  remote: "remote 远程",
  issue: "issue ticket bug 工单 缺陷 问题",
  review: "pull pr mr 合并请求 拉取请求",
  comment: "comment 评论",
  web: "web website url html 网页 网站 链接 页面",
  snapshot: "snapshot 快照",
  message: "message dm 消息 私信 留言",
  mail: "mail email 邮件 邮箱",
  channel: "channel chat group conversation 频道 群 群聊 会话 对话",
  user: "user member person people contact 用户 成员 联系人 同事 大家",
  event: "event meeting calendar schedule 日程 会议 日历 安排",
  document: "document doc 文档",
  note: "note memo 笔记 备忘",
  drive: "drive cloud 云盘 网盘",
  image: "image picture photo screenshot 图片 照片 截图 图像",
  database: "database db sql 数据库",
  table: "table 表 数据表 表格",
  structure: "structure schema column 结构 字段",
  order: "order 订单",
  price: "price quote 价格 报价",
  weather: "weather forecast 天气 预报",
  translate: "translate translation 翻译",
  location: "location map place 位置 地点 地图",
}

const READING: readonly string[] = ["list", "show", "check", "search", "compare", "question"]
const CHANGING: readonly string[] = [
  "create",
  "write",
  "edit",
  "rename",
  "move",
  "copy",
  "replace",
  "delete",
  "run",
  "stop",
  "send",
  "merge",
]

/** Words that say nothing about a tool, dropped before they can match by accident. */
const NOISE =
  "a an the of in on to for from with and or by at is are was were be do does it its this that these those here there my me i all any some how 的 了 和 与 或 在 里 中 把 给 往 被 请 我 我的 这 那 这个 那个 这些 那些 一个 一下 某个 所有 全部 里面 已经 还 到 从"

/** Each known word as the terms it stands for; noise stands for none. */
const LEXICON: ReadonlyMap<string, readonly string[]> = (() => {
  const entries = new Map<string, string[]>()
  for (const word of NOISE.split(" ")) entries.set(word, [])
  for (const [concept, words] of Object.entries(CONCEPTS))
    for (const word of words.split(" ")) {
      const known = entries.get(word)
      if (known) known.push(`#${concept}`)
      else entries.set(word, [`#${concept}`])
    }
  return entries
})()
const LONGEST_WORD = Math.max(...[...LEXICON.keys()].map((word) => word.length))

const CJK = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}"
const RUNS = new RegExp(`[${CJK}]+|[^${CJK}]+`, "gu")
const STARTS_CJK = new RegExp(`^[${CJK}]`, "u")

/** English plurals, so "processes" finds `get_process`. */
function singular(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`
  if (word.length > 4 && /(?:ss|x|ch|sh)es$/.test(word)) return word.slice(0, -2)
  return word.length > 3 && /[^sui]s$/.test(word) ? word.slice(0, -1) : word
}

/** Split an unspaced run by the longest known word; what is left becomes character pairs. */
function segment(run: string, add: (term: string) => void): void {
  const chars = [...run]
  let unknown: string[] = []
  const flush = () => {
    for (let i = 0; i + 1 < unknown.length; i += 1) add(unknown[i]! + unknown[i + 1]!)
    if (unknown.length === 1 && chars.length === 1) add(unknown[0]!)
    unknown = []
  }
  for (let at = 0; at < chars.length;) {
    let length = Math.min(LONGEST_WORD, chars.length - at)
    while (length > 0 && !LEXICON.has(chars.slice(at, at + length).join(""))) length -= 1
    if (length === 0) {
      unknown.push(chars[at]!)
      at += 1
      continue
    }
    flush()
    for (const term of LEXICON.get(chars.slice(at, at + length).join(""))!) add(term)
    at += length
  }
  flush()
}

/** The terms of one text: `#concept` for known words, the word or character pair itself otherwise. */
function termsOf(text: string): Set<string> {
  const terms = new Set<string>()
  const add = (term: string) => terms.add(term)
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase()
  for (const word of spaced.split(/[^\p{L}\p{N}]+/u)) {
    for (const [run] of word.matchAll(RUNS)) {
      if (STARTS_CJK.test(run)) {
        segment(run, add)
        continue
      }
      const known = LEXICON.get(run) ?? LEXICON.get(singular(run))
      if (known) known.forEach(add)
      else add(singular(run))
    }
  }
  return terms
}

const states = (terms: ReadonlySet<string>, concepts: readonly string[]) =>
  concepts.some((concept) => terms.has(`#${concept}`))

/**
 * Whether calling the tool changes something: what its owner declares, else
 * the verb in its name, else the verb its description opens with.
 */
function changesState(tool: RankedTool, bareName: string): boolean {
  if (tool.readOnly !== undefined) return !tool.readOnly
  const words = [
    ...bareName.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[^A-Za-z0-9]+/),
    tool.description.trimStart().split(/[^A-Za-z]/, 1)[0]!,
  ]
  for (const word of words) {
    const terms = termsOf(word)
    if (states(terms, CHANGING)) return true
    if (states(terms, READING)) return false
  }
  return false
}

interface IndexedTool extends RankedTool {
  lowerName: string
  lowerHints: string
  /** Everything searchable, for a word that only matches inside another one. */
  haystack: string
  nameTerms: ReadonlySet<string>
  hintTerms: ReadonlySet<string>
  descriptionTerms: ReadonlySet<string>
  changes: boolean
}

function indexTool(tool: RankedTool): IndexedTool {
  const hints = tool.hints ?? ""
  return {
    ...tool,
    lowerName: tool.name.toLowerCase(),
    lowerHints: hints.toLowerCase(),
    haystack: `${tool.name} ${tool.description} ${hints}`.toLowerCase(),
    nameTerms: termsOf(tool.name),
    hintTerms: termsOf(hints),
    descriptionTerms: termsOf(tool.description),
    changes: changesState(tool, tool.name.replace(/^mcp__.+?__/, "")),
  }
}

/** How strongly the tool carries one query term; 0 when it does not. */
function termWeight(tool: IndexedTool, term: string): number {
  if (tool.nameTerms.has(term)) return 3
  if (tool.hintTerms.has(term)) return 2
  if (tool.descriptionTerms.has(term)) return 1
  return !term.startsWith("#") && term.length > 1 && tool.haystack.includes(term) ? 0.5 : 0
}

/** A tool that changes something, offered to a request that only asks to read. */
const WRONG_EFFECT = 0.3

/**
 * Rank a fixed catalog. Returns every tool the query touches, best first.
 * The index is built on the first search, so a session that never searches
 * never pays for it.
 */
export function createToolRanker(tools: readonly RankedTool[]): (query: string) => string[] {
  let index: IndexedTool[] | undefined
  return (query) => {
    const normalized = query.trim().toLowerCase()
    if (!normalized) return []
    index ??= tools.map(indexTool)
    const asked = termsOf(query)
    const readRequest = states(asked, READING) && !states(asked, CHANGING)
    asked.delete("#question")
    const columns = [...asked].map((term) => {
      const weights = index!.map((tool) => termWeight(tool, term))
      const carriers = weights.reduce((count, weight) => count + (weight > 0 ? 1 : 0), 0)
      return { weights, rarity: carriers ? Math.log(1 + index!.length / carriers) : 0 }
    })
    const total = columns.reduce((sum, { rarity }) => sum + rarity, 0)

    const score = (tool: IndexedTool, at: number): number => {
      if (tool.lowerName === normalized) return 1_000
      if (tool.lowerName.replaceAll("_", " ") === normalized) return 900
      if (tool.lowerHints.includes(normalized)) return 900
      if (tool.lowerName.includes(normalized)) return 500
      const matched = columns.reduce((sum, { weights, rarity }) => sum + weights[at]! * rarity, 0)
      const phrase = tool.haystack.includes(normalized) ? 150 : 0
      const relevance = phrase + (total ? (100 * matched) / total : 0)
      return relevance * (readRequest && tool.changes ? WRONG_EFFECT : 1)
    }
    return index
      .map((tool, at) => ({ tool, score: score(tool, at) }))
      .filter((entry) => entry.score > 0)
      .sort(
        (a, b) =>
          b.score - a.score ||
          Number(a.tool.changes) - Number(b.tool.changes) ||
          a.tool.nameTerms.size - b.tool.nameTerms.size ||
          (a.tool.name < b.tool.name ? -1 : 1)
      )
      .map((entry) => entry.tool.name)
  }
}
