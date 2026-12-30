/**
 * Cards for in-chat command replies, help/welcome and closed approval cards,
 * drawn with the shared kit (`card-kit.ts`).
 *
 * The replies themselves are written once for every platform as bilingual
 * text (`commands/render.ts`: "来源 / source: …"). On Feishu that text is
 * read back into structure rather than shown as lines: a heading ending in a
 * colon becomes a section title, `• label: value` lines become tiles, a
 * command list becomes code-styled rows, a numbered list keeps its order and
 * marks the current entry. The bot runs on the Chinese Feishu
 * (`open.feishu.cn`), and a bare `/status` says nothing about its sender's
 * language, so labels and headings show their Chinese half; values keep what
 * the reply wrote.
 */

import { nanoid } from "nanoid"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import type { ControlCommandName } from "@/lib/connectors/commands/registry"
import type { StatusView } from "@/lib/connectors/commands/render"
import { hasNoLeakingPii, normalizeForRedaction, redactText } from "@cognia/redact"
import type { ScheduledTask } from "@/types/scheduler"
import {
  manualRunConfirmation,
  manualRunException,
  type ManualRunException,
} from "@/lib/scheduler/sources/app-task-mapper"
import {
  LARK_ICON,
  disarmLarkCardTags,
  escapeLarkCardText,
  larkButton,
  larkCallout,
  larkCard,
  larkFieldGrid,
  larkGreyText,
  larkHealthDots,
  larkInlineCode,
  larkLocalDateTimePair,
  larkMarkdown,
  larkNote,
  larkSectionTitle,
  larkStatusTag,
  type LarkCardTone,
  type LarkField,
  type LarkHeaderTag,
  type LarkIcon,
} from "./card-kit"

/** The header each command's reply carries. */
const COMMAND_HEADERS: Record<ControlCommandName, { title: string; icon: LarkIcon }> = {
  help: { title: "帮助", icon: LARK_ICON.help },
  commands: { title: "全部命令", icon: LARK_ICON.list },
  status: { title: "会话状态", icon: LARK_ICON.settings },
  sessions: { title: "会话列表", icon: LARK_ICON.history },
  dir: { title: "工作目录", icon: LARK_ICON.folder },
  new: { title: "新会话", icon: LARK_ICON.add },
  switch: { title: "切换会话", icon: LARK_ICON.switch },
  resume: { title: "恢复会话", icon: LARK_ICON.history },
  automation: { title: "自动化订阅", icon: LARK_ICON.settings },
  mode: { title: "行为模式", icon: LARK_ICON.settings },
  model: { title: "模型", icon: LARK_ICON.bot },
  reasoning: { title: "思考强度", icon: LARK_ICON.settings },
  character: { title: "角色", icon: LARK_ICON.member },
  team: { title: "Agent 团队", icon: LARK_ICON.member },
  workflow: { title: "工作流", icon: LARK_ICON.list },
  agent: { title: "话题 Agent", icon: LARK_ICON.bot },
  goal: { title: "目标", icon: LARK_ICON.todo },
  tasks: { title: "定时任务", icon: LARK_ICON.calendar },
  schedule: { title: "定时任务", icon: LARK_ICON.calendar },
  handoff: { title: "转交给人", icon: LARK_ICON.member },
  delegate: { title: "委派", icon: LARK_ICON.switch },
  auth: { title: "授权", icon: LARK_ICON.safe },
  bind: { title: "绑定身份", icon: LARK_ICON.safe },
}

const READ_COMMANDS = new Set(["commands", "status", "sessions", "dir", "tasks", "agent"])

/**
 * The Chinese half of a bilingual "中文 / English" phrase, and of every
 * bracketed "（中文 / English）" aside inside one. A phrase that is not
 * bilingual comes back unchanged.
 */
export function chineseHalf(text: string): string {
  const asides = text.replace(/（([^（）/]+?) \/ [^（）]+?）/g, "（$1）")
  // A real pair splits at a " / " with Chinese before it and none after;
  // anything else ("会话 / session: 青松") is not one phrase twice.
  const cjk = /[㐀-鿿]/
  for (let at = asides.indexOf(" / "); at > 0; at = asides.indexOf(" / ", at + 1)) {
    const before = asides.slice(0, at).trim()
    const after = asides.slice(at + 3).trim()
    if (after && cjk.test(before) && !cjk.test(after)) return before
  }
  return asides
}

/** The shared frame: help/welcome surfaces and closed approval cards use it too. */
export function buildLarkCommandFrame(
  title: string,
  elements: Record<string, unknown>[],
  tone: LarkCardTone = "info",
  options: {
    icon?: LarkIcon
    subtitle?: string
    tags?: Array<{ text: string; tone?: LarkCardTone }>
  } = {}
): Record<string, unknown> {
  return larkCard({
    header: {
      title,
      tone,
      icon:
        options.icon ??
        (tone === "warning"
          ? LARK_ICON.warning
          : tone === "danger"
            ? LARK_ICON.error
            : tone === "success"
              ? LARK_ICON.success
              : undefined),
      ...(options.subtitle ? { subtitle: options.subtitle } : {}),
      ...(options.tags?.length ? { tags: options.tags } : {}),
    },
    elements,
  })
}

type Block =
  | { kind: "title"; text: string }
  | { kind: "fields"; fields: LarkField[] }
  | { kind: "commands"; rows: Array<{ usage: string; desc: string }> }
  | { kind: "list"; rows: Array<{ text: string; current: boolean }> }
  | { kind: "text"; lines: string[] }

/** `• label: value`, or a bare `中文 / english: value` (a bare one needs a value). */
const FIELD_LINE =
  /^(?:[•·-]\s+([^:：]{1,60})[:：]\s*(.*)|([^:：/]{1,30} \/ [^:：]{1,40})[:：]\s*(\S.*))$/
const COMMAND_LINE = /^(?:[•·-]\s+)?(\/[^\s—]+(?:\s+[^—]*?)?)\s+—\s+(.*)$/
const LIST_LINE = /^(\d+)\.\s+(.*)$/
const CURRENT_MARK = /\s*←\s*当前(?:\s*\/\s*active)?\s*$/

function parseReply(text: string): Block[] {
  const blocks: Block[] = []
  const last = () => blocks[blocks.length - 1]
  for (const raw of text.split("\n")) {
    const line = raw.trim()
    if (!line) continue
    const command = line.match(COMMAND_LINE)
    if (command) {
      const previous = last()
      const row = { usage: command[1].trim(), desc: chineseHalf(command[2].trim()) }
      if (previous?.kind === "commands") previous.rows.push(row)
      else blocks.push({ kind: "commands", rows: [row] })
      continue
    }
    const field = line.match(FIELD_LINE)
    if (field) {
      const previous = last()
      const entry = {
        label: chineseHalf((field[1] ?? field[3]).trim()),
        value: escapeLarkCardText(chineseHalf((field[2] ?? field[4]).trim())),
      }
      if (previous?.kind === "fields") previous.fields.push(entry)
      else blocks.push({ kind: "fields", fields: [entry] })
      continue
    }
    const item = line.match(LIST_LINE)
    if (item) {
      const previous = last()
      const current = CURRENT_MARK.test(item[2])
      const row = { text: `${item[1]}. ${item[2].replace(CURRENT_MARK, "")}`, current }
      if (previous?.kind === "list") previous.rows.push(row)
      else blocks.push({ kind: "list", rows: [row] })
      continue
    }
    if (/[:：]$/.test(line) && line.length <= 80) {
      blocks.push({ kind: "title", text: chineseHalf(line.slice(0, -1).trim()) })
      continue
    }
    const previous = last()
    const paragraph = chineseHalf(line.replace(/^[•·-]\s+/, ""))
    if (previous?.kind === "text") previous.lines.push(paragraph)
    else blocks.push({ kind: "text", lines: [paragraph] })
  }
  return blocks
}

type CommandCategory = "session" | "model" | "orchestration" | "ops"

const COMMAND_CATEGORY_META: Record<
  CommandCategory,
  { short: string; color: "blue" | "purple" | "turquoise" | "orange" }
> = {
  session: { short: "会话", color: "blue" },
  model: { short: "配置", color: "purple" },
  orchestration: { short: "编排", color: "turquoise" },
  ops: { short: "运维", color: "orange" },
}

const COMMAND_CATEGORY_ORDER: readonly CommandCategory[] = [
  "session",
  "model",
  "orchestration",
  "ops",
]

const COMMAND_CATEGORY_MAP: Record<string, CommandCategory> = {
  status: "session",
  sessions: "session",
  new: "session",
  switch: "session",
  resume: "session",
  dir: "session",
  commands: "session",
  help: "session",
  model: "model",
  mode: "model",
  reasoning: "model",
  character: "model",
  team: "orchestration",
  workflow: "orchestration",
  goal: "orchestration",
  delegate: "orchestration",
  handoff: "orchestration",
  agent: "orchestration",
  tasks: "ops",
  schedule: "ops",
  automation: "ops",
  auth: "ops",
  bind: "ops",
}

function classifyCommandCategory(usage: string): CommandCategory {
  const verb = usage.replace(/^\//, "").split(/\s+/)[0]?.toLowerCase() ?? ""
  return COMMAND_CATEGORY_MAP[verb] ?? "session"
}

function buildCommandsTableElement(
  rows: ReadonlyArray<{ usage: string; desc: string }>
): Record<string, unknown> {
  const sorted = [...rows].sort((a, b) => {
    const ca = COMMAND_CATEGORY_ORDER.indexOf(classifyCommandCategory(a.usage))
    const cb = COMMAND_CATEGORY_ORDER.indexOf(classifyCommandCategory(b.usage))
    return ca - cb
  })
  return {
    tag: "table",
    page_size: 7,
    row_height: "low",
    header_style: {
      text_align: "left",
      text_size: "normal",
      background_style: "grey",
      text_color: "grey",
      bold: true,
      lines: 1,
    },
    columns: [
      { name: "cat", display_name: "分类", data_type: "options", width: "auto" },
      { name: "cmd", display_name: "命令与参数", data_type: "markdown", width: "auto" },
      { name: "desc", display_name: "说明", data_type: "text", width: "auto" },
    ],
    rows: sorted.map((row) => {
      const cat = COMMAND_CATEGORY_META[classifyCommandCategory(row.usage)]
      const safeUsage = disarmLarkCardTags(row.usage.replace(/[\r\n]+/g, " ").trim())
      const [verb = safeUsage, ...rest] = safeUsage.split(/\s+/)
      const args = rest.join(" ")
      const cmdMd = args
        ? `${larkInlineCode(verb)} <font color='grey'>${escapeLarkCardText(args)}</font>`
        : larkInlineCode(verb)
      return {
        cat: [{ text: cat.short, color: cat.color }],
        cmd: cmdMd,
        desc: disarmLarkCardTags(row.desc),
      }
    }),
  }
}

function renderBlocks(blocks: Block[]): Record<string, unknown>[] {
  const elements: Record<string, unknown>[] = []
  let tables = 0
  for (const block of blocks) {
    switch (block.kind) {
      case "title":
        elements.push(larkSectionTitle(block.text))
        break
      case "fields":
        elements.push(...larkFieldGrid(block.fields))
        break
      case "commands": {
        if (tables < 5) {
          tables++
          elements.push(buildCommandsTableElement(block.rows))
        } else {
          elements.push(
            larkMarkdown(
              block.rows
                .map(
                  (row) =>
                    `${larkInlineCode(row.usage)} <font color='grey'>${escapeLarkCardText(disarmLarkCardTags(row.desc))}</font>`
                )
                .join("\n")
            )
          )
        }
        break
      }
      case "list":
        elements.push(
          larkMarkdown(
            block.rows
              .map(
                (row) =>
                  `${escapeLarkCardText(row.text)}${row.current ? " <text_tag color='blue'>当前</text_tag>" : ""}`
              )
              .join("\n")
          )
        )
        break
      case "text":
        elements.push(larkMarkdown(block.lines.map(escapeLarkCardText).join("\n")))
        break
    }
  }
  return elements
}

/** A command reply: the command's header over its text, read back into structure. */
export function buildLarkCommandReply(
  command: string,
  text: string,
  outcome: "applied" | "denied" | "unknown"
): MessageSegment {
  const known = COMMAND_HEADERS[command as ControlCommandName]
  const tone: LarkCardTone =
    outcome !== "applied" ? "warning" : READ_COMMANDS.has(command) ? "info" : "success"
  const title =
    outcome === "unknown" ? "未知命令" : outcome === "denied" ? "未执行" : (known?.title ?? "命令")
  const icon =
    outcome === "applied"
      ? (known?.icon ?? LARK_ICON.info)
      : outcome === "denied"
        ? LARK_ICON.safe
        : LARK_ICON.warning
  let elements: Record<string, unknown>[]
  let headerTags: LarkHeaderTag[] | undefined
  let subtitle = `/${command}`
  if (outcome === "applied") {
    const parsed = parseReply(text)
    if (command === "commands") {
      const commandRows = parsed.flatMap((block) => (block.kind === "commands" ? block.rows : []))
      if (commandRows.length > 0) {
        subtitle = "/commands · 发送对应斜杠指令即可直接生效"
        headerTags = [{ text: `${commandRows.length} 条指令`, tone: "info" }]
        elements = [
          buildCommandsTableElement(commandRows),
          larkNote(
            "提示：在飞书输入框直接键入 `/` 也可唤起快捷命令菜单 · 发送 `/help` 查看按钮入口"
          ),
        ]
      } else {
        elements = renderBlocks(parsed)
      }
    } else {
      elements = renderBlocks(parsed)
    }
  } else {
    // The first line says what happened, as one tinted line; the rest is the
    // hint. The unknown command's own line names a value in its English
    // half, so its lead is written here instead.
    const [first = "", ...rest] = text.split("\n")
    const lead =
      outcome === "unknown"
        ? `未知命令：/${command}`
        : chineseHalf(first.trim()) || "你没有权限在此会话执行该命令"
    elements = [
      larkCallout(escapeLarkCardText(lead), "warning", LARK_ICON.warning),
      ...renderBlocks(parseReply(rest.join("\n"))),
    ]
  }
  if (elements.length > 60) elements = [larkMarkdown(escapeLarkCardText(text))]
  return {
    type: "card",
    card: {
      kind: "lark",
      payload: larkCard({
        header: {
          title,
          subtitle,
          icon,
          tone,
          ...(headerTags?.length ? { tags: headerTags } : {}),
        },
        elements: elements.length ? elements : [larkMarkdown("—")],
        summary: `${title} · /${command}`,
      }),
    },
  }
}

/**
 * `/status` from its structured view: what answers in this chat up front as
 * tiles, the routing that decided it folded away below.
 */
export function buildLarkStatusCard(view: StatusView): MessageSegment {
  const cleanRule = (rule: string) =>
    chineseHalf(
      rule.replace(/([㐀-鿿][^/:：\n]{0,20}) \/ [A-Za-z][A-Za-z0-9 _-]{0,30}([:：])/g, "$1$2")
    )
  const value = (text: string) => escapeLarkCardText(cleanRule(text || "—"))
  const modelTag = chineseHalf(view.model || "—")
    .split("（")[0]!
    .trim()
    .slice(0, 20)
  const approvalTag = chineseHalf(view.approvalMode || "—").slice(0, 16)
  const primary: LarkField[] = [
    { label: "行为", value: value(view.behaviour) },
    { label: "模型", value: value(view.model) },
    { label: "思考强度", value: value(view.reasoning) },
    { label: "审批", value: value(view.approvalMode) },
    { label: "角色", value: value(view.character) },
    { label: "团队", value: value(view.team) },
    ...(view.assignee ? [{ label: "分配", value: value(view.assignee) }] : []),
  ]
  const secondary: LarkField[] = [
    { label: "提供商", value: value(view.provider) },
    { label: "角色团队", value: value(view.characterTeam) },
    { label: "工作流", value: value(view.workflow) },
    { label: "来源", value: value(view.routeSource) },
    { label: "匹配规则", value: value(view.matchedRule) },
    { label: "回复 Adapter", value: value(view.responseAdapter) },
    { label: "兼容模式", value: value(view.mode) },
  ]
  const rules = view.enabledRules.length
    ? view.enabledRules.map((rule) => escapeLarkCardText(cleanRule(rule))).join("\n")
    : "无"
  return {
    type: "card",
    card: {
      kind: "lark",
      payload: larkCard({
        header: {
          title: "会话状态",
          subtitle: `${view.sessionTitle} · ${view.sessionIdPrefix}`,
          icon: LARK_ICON.settings,
          tone: "info",
          tags: [
            ...(modelTag ? [{ text: modelTag, tone: "info" as const }] : []),
            ...(approvalTag ? [{ text: approvalTag, tone: "neutral" as const }] : []),
          ],
        },
        summary: `会话状态 · ${chineseHalf(view.model || "—")}`,
        elements: [
          ...larkFieldGrid(primary),
          {
            tag: "collapsible_panel",
            expanded: false,
            header: {
              title: { tag: "markdown", content: "**更多配置与路由规则**" },
              background_color: "grey-50",
              padding: "8px 12px 8px 12px",
              icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px" },
              icon_position: "right",
              icon_expanded_angle: -180,
            },
            border: { color: "grey-100", corner_radius: "6px" },
            padding: "8px 12px 12px 12px",
            vertical_spacing: "8px",
            elements: [
              ...larkFieldGrid(secondary),
              larkSectionTitle("已启用规则（按优先级）"),
              larkMarkdown(rules),
            ],
          },
          larkNote("后续消息会按其文本、发送者和频道重新匹配，路由可能不同。"),
        ],
      }),
    },
  }
}

/**
 * Told to someone the bot does not know yet: the bind code an administrator
 * approves, large enough to read out, with a crisp two-step onboarding guide.
 */
export function buildLarkBindNoticeCard(bindCode: string): MessageSegment {
  const code = escapeLarkCardText(bindCode)
  return {
    type: "card",
    card: {
      kind: "lark",
      payload: larkCard({
        header: {
          title: "需要先关联账号",
          subtitle: "Cognia 还不认识这个飞书账号",
          icon: LARK_ICON.safe,
          tone: "warning",
          tags: [{ text: "15 分钟内有效", tone: "warning" }],
        },
        summary: `需要先关联账号 · 绑定码 ${bindCode}`,
        elements: [
          larkMarkdown("请把下面的绑定码发给管理员，审批通过后即可开始对话。"),
          {
            tag: "column_set",
            background_style: "grey-50",
            columns: [
              {
                tag: "column",
                width: "weighted",
                weight: 1,
                padding: "12px 16px 12px 16px",
                vertical_spacing: "2px",
                elements: [
                  larkNote("绑定码"),
                  { tag: "markdown", content: `**${code}**`, text_size: "heading-2" },
                ],
              },
            ],
          },
          ...larkFieldGrid([
            {
              label: "1. 发给管理员",
              value: "在 Cognia 桌面端「飞书连接 → 成员绑定」输入绑定码审批",
            },
            { label: "2. 开始对话", value: "审批通过后直接回复消息即可生效，无需重新绑定" },
          ]),
          larkNote(
            `This Feishu account is not linked to Cognia yet. Ask your administrator to approve bind code ${code}.`
          ),
        ],
      }),
    },
  }
}

function formatScheduleCadence(task: ScheduledTask): string {
  const { trigger } = task
  if (trigger.type === "interval" && typeof trigger.intervalMs === "number") {
    const sec = Math.max(1, Math.round(trigger.intervalMs / 1_000))
    if (sec % 86_400 === 0) return `每 ${sec / 86_400} 天`
    if (sec % 3_600 === 0) return `每 ${sec / 3_600} 小时`
    if (sec % 60 === 0) return `每 ${sec / 60} 分钟`
    return `每 ${sec} 秒`
  }
  if (trigger.type === "cron" && trigger.cronExpression) {
    const expr = trigger.cronExpression.trim()
    const parts = expr.split(/\s+/)
    const [min, hour, dom, mon, dow] = parts.length === 6 ? parts.slice(1) : parts
    if (min && hour && /^\d+$/.test(min) && /^\d+$/.test(hour) && dom === "*" && mon === "*") {
      const hhmm = `${hour.padStart(2, "0")}:${min.padStart(2, "0")}`
      if (dow === "*") return `每天 ${hhmm}`
      if (dow === "1-5") return `工作日 ${hhmm}`
      const weekMap: Record<string, string> = {
        "0": "周日",
        "1": "周一",
        "2": "周二",
        "3": "周三",
        "4": "周四",
        "5": "周五",
        "6": "周六",
        "7": "周日",
      }
      if (dow && weekMap[dow]) return `每${weekMap[dow]} ${hhmm}`
    }
    return `Cron ${expr}`
  }
  if (trigger.type === "once" && trigger.runAt) {
    return "单次执行"
  }
  return trigger.type
}

function cleanTaskTitle(name: string): string {
  const cleaned = name.replace(/^IM:\s*/i, "").trim() || name
  const redacted = redactText(normalizeForRedaction(cleaned)).redacted
  return hasNoLeakingPii(redacted) ? redacted : "定时任务"
}

function taskHealthPulse(task: ScheduledTask): string | undefined {
  const total = Math.max(0, task.runCount ?? 0)
  if (total === 0) return undefined
  const fails = Math.min(7, Math.max(0, task.consecutiveFailures ?? task.failureCount ?? 0))
  const shown = Math.min(7, total)
  const oks = Math.max(0, shown - fails)
  const outcomes: Array<"success" | "failed"> = [
    ...Array.from({ length: oks }, () => "success" as const),
    ...Array.from({ length: fails }, () => "failed" as const),
  ]
  return larkHealthDots(outcomes)
}

/**
 * Native Feishu `/tasks` card: local_datetime next-run times, human-readable
 * cadence, health pulse dots, error callout surface, and automatic Card 2.0
 * native `table` switch when 5+ tasks are present. Never emits broken `cognia://` links.
 */
export type LarkTasksFilter = "all" | "active" | "error" | "paused"

export interface LarkScheduleTarget {
  task: ScheduledTask
  manualException?: ManualRunException
}

export interface LarkTasksCardOptions {
  t: (key: string, values?: Record<string, string>) => string
  filter?: LarkTasksFilter
  conversationKey?: string
  step?: number
  targets?: Map<string, LarkScheduleTarget>
}

function scheduleControls(
  source: "list" | "created",
  { filter = "all", step = 0, targets, t }: LarkTasksCardOptions
) {
  const surfaceId = `schedule-${source}:${nanoid()}`
  const value = (
    taskAction: ExtractedScheduleTaskCallback["taskAction"],
    task?: ScheduledTask,
    selected = filter,
    manualException?: ManualRunException
  ) => {
    const actionId = `schedule_task:${nanoid()}`
    if (task) targets?.set(actionId, { task, manualException })
    return {
      actionId,
      surfaceId,
      componentId: `${source}-${taskAction}`,
      action: "schedule_task",
      taskAction,
      ...(source === "created" ? { source: "schedule_created" } : {}),
      filter: selected,
      step,
    }
  }
  const run = (task: ScheduledTask) => {
    const review = manualRunException(task, Date.now())
    return {
      confirm:
        review &&
        manualRunConfirmation(
          review,
          { id: disarmLarkCardTags(task.id), name: cleanTaskTitle(task.name) },
          t
        ),
      behaviors: [{ type: "callback", value: value("run_now", task, filter, review) }],
    }
  }
  return { value, run }
}

function isTaskAutoPaused(task: ScheduledTask): boolean {
  return task.status === "paused" && task.lastTerminalReason === "auto-paused"
}

function localizedTaskStatusLabel(task: ScheduledTask, t: LarkTasksCardOptions["t"]): string {
  const fails = task.consecutiveFailures ?? 0
  const maxFails = task.config?.pauseAfterConsecutiveFailures
  if (isTaskAutoPaused(task)) {
    return maxFails ? `已自动熔断 ${fails}/${maxFails}` : "已自动熔断"
  }
  if (fails > 0 && task.status === "active") {
    return maxFails ? `连续失败 ${fails}/${maxFails}` : `连败 ${fails} 次`
  }
  if (task.status === "active") return "运行中"
  if (task.status === "paused") return "已暂停"
  if (task.status === "expired")
    return task.trigger.type === "once" ? "一次性已结束" : t("statuses.expired")
  if (task.status === "disabled") return "已禁用"
  return task.status
}

export function buildLarkTasksCard(
  tasks: readonly ScheduledTask[],
  quota: number,
  options: LarkTasksCardOptions
): MessageSegment {
  const activeCount = tasks.filter((task) => task.status === "active").length
  const failedCount = tasks.filter(
    (task) => (task.consecutiveFailures ?? 0) > 0 || isTaskAutoPaused(task)
  ).length
  const pausedCount = tasks.filter((task) => task.status === "paused").length
  const filter: LarkTasksFilter = options.filter ?? "all"
  const headerTags: Array<{ text: string; tone?: LarkCardTone }> = [
    { text: `运行中 ${activeCount}`, tone: activeCount > 0 ? "success" : "neutral" },
    ...(failedCount > 0 ? [{ text: `异常 ${failedCount}`, tone: "danger" as const }] : []),
    { text: `配额 ${tasks.length}/${quota}`, tone: "neutral" },
  ]

  if (tasks.length === 0) {
    return {
      type: "card",
      card: {
        kind: "lark",
        payload: larkCard({
          header: {
            title: "定时任务",
            subtitle: "/tasks · 本会话暂无定时任务",
            icon: LARK_ICON.calendar,
            tone: "info",
            tags: [{ text: `0/${quota}`, tone: "neutral" }],
          },
          summary: "定时任务 · 本会话暂无定时任务",
          elements: [
            larkCallout(
              `**快速创建本会话定时任务**\n\`/schedule 30m 检查生产接口错误率\`\n\`/schedule cron 30 9 * * 1-5 汇总昨日 CI 与待办 PR\``,
              "info",
              LARK_ICON.calendar
            ),
            larkNote(`最小间隔 60 秒 · 单会话上限 ${quota} 个 · 执行异常时自动在群内提醒`),
          ],
        }),
      },
    }
  }

  const { value: taskCallbackValue, run } = scheduleControls("list", options)
  const filteredTasks = tasks.filter((task) => {
    if (filter === "active") return task.status === "active"
    if (filter === "error") return (task.consecutiveFailures ?? 0) > 0 || isTaskAutoPaused(task)
    if (filter === "paused") return task.status === "paused"
    return true
  })

  const elements: Record<string, unknown>[] = []

  if (tasks.length >= 2 || filter !== "all") {
    const filterBtn = (mode: LarkTasksFilter, label: string) =>
      larkButton({
        text: label,
        type: filter === mode ? "primary_filled" : "default",
        size: "small",
        behaviors: [
          {
            type: "callback",
            value: taskCallbackValue("filter", undefined, mode),
          },
        ],
      })
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "6px",
      columns: [
        { tag: "column", width: "auto", elements: [filterBtn("all", `全部 ${tasks.length}`)] },
        { tag: "column", width: "auto", elements: [filterBtn("active", `运行中 ${activeCount}`)] },
        ...(failedCount > 0
          ? [
              {
                tag: "column",
                width: "auto",
                elements: [filterBtn("error", `异常/熔断 ${failedCount}`)],
              },
            ]
          : []),
        ...(pausedCount > 0
          ? [
              {
                tag: "column",
                width: "auto",
                elements: [filterBtn("paused", `已暂停 ${pausedCount}`)],
              },
            ]
          : []),
      ],
    })
  }

  if (filteredTasks.length === 0) {
    elements.push(
      larkCallout(
        filter === "error"
          ? "**当前无异常任务** · 所有定时任务均运行正常。"
          : "**当前筛选条件下暂无任务** · 点击上方「全部」查看全部定时任务。",
        "info",
        LARK_ICON.info
      )
    )
  } else if (filteredTasks.length <= 4) {
    filteredTasks.forEach((task) => {
      const consecutiveFails = task.consecutiveFailures ?? 0
      const autoPaused = isTaskAutoPaused(task)
      const isFailing = autoPaused || consecutiveFails > 0
      const terminal = task.status === "expired" || task.status === "disabled"
      const statusKey = isFailing
        ? "failed"
        : task.status === "active"
          ? "completed"
          : task.status === "paused"
            ? "waiting"
            : "skipped"
      const statusText = localizedTaskStatusLabel(task, options.t)
      const cadence = formatScheduleCadence(task)
      const nextRun =
        task.status === "active" && task.nextRunAt
          ? `下次 ${larkLocalDateTimePair(task.nextRunAt.getTime())}`
          : autoPaused
            ? "已熔断暂停"
            : task.status === "paused"
              ? "已暂停触发"
              : "—"
      const pulse = taskHealthPulse(task)
      const stats =
        task.runCount > 0
          ? `${task.successCount} 成功${task.failureCount > 0 ? ` · ${task.failureCount} 失败` : ""}`
          : "尚未执行"
      const metaLine = [
        larkGreyText(cadence),
        larkInlineCode(task.id),
        nextRun,
        pulse,
        larkGreyText(stats),
      ]
        .filter(Boolean)
        .join(larkGreyText(" · "))

      const safeTaskName = cleanTaskTitle(task.name)
      const tileElements: Record<string, unknown>[] = [
        larkMarkdown(
          `${larkStatusTag(statusKey, statusText)} **${escapeLarkCardText(safeTaskName)}**`
        ),
        larkMarkdown(metaLine, { text_size: "notation" }),
      ]
      if (isFailing && task.lastError) {
        const redactedErr = redactText(normalizeForRedaction(task.lastError.slice(0, 120))).redacted
        const safeErr = hasNoLeakingPii(redactedErr) ? redactedErr : "执行失败（详情已脱敏）"
        tileElements.push(
          larkMarkdown(`<font color='red'>上次错误：${escapeLarkCardText(safeErr)}</font>`, {
            text_size: "notation",
          })
        )
      }

      // Per-row semantic micro actions (auto-paused → resume & reset; expired → re-run & clean)
      const rowActions: Record<string, unknown>[] = []
      if (autoPaused) {
        rowActions.push(
          larkButton({
            text: "恢复并重置计数",
            type: "primary_filled",
            size: "small",
            icon: LARK_ICON.resume,
            behaviors: [{ type: "callback", value: taskCallbackValue("resume", task) }],
          }),
          larkButton({
            text: "仅试跑一次",
            type: "text",
            size: "small",
            icon: LARK_ICON.refresh,
            ...run(task),
          })
        )
      } else if (terminal) {
        rowActions.push(
          larkButton({
            text: "再次运行",
            type: "text",
            size: "small",
            icon: LARK_ICON.refresh,
            ...run(task),
          })
        )
      } else {
        rowActions.push(
          larkButton({
            text: isFailing ? "立即重试" : "立即运行",
            type: isFailing ? "primary_filled" : "text",
            size: "small",
            icon: isFailing ? LARK_ICON.refresh : LARK_ICON.resume,
            ...run(task),
          }),
          larkButton({
            text: task.status === "active" ? "暂停" : "恢复",
            type: "text",
            size: "small",
            icon: task.status === "active" ? LARK_ICON.pause : LARK_ICON.resume,
            behaviors: [
              {
                type: "callback",
                value: taskCallbackValue(task.status === "active" ? "pause" : "resume", task),
              },
            ],
          })
        )
      }
      rowActions.push(
        larkButton({
          text: terminal ? "清理" : "删除",
          type: "danger_text",
          size: "small",
          icon: LARK_ICON.close,
          confirm: {
            title: "确认删除该定时任务？",
            text: `删除「${safeTaskName.slice(0, 40)}」后将立即停止调度，此操作不可撤销。`,
          },
          behaviors: [{ type: "callback", value: taskCallbackValue("delete", task) }],
        })
      )

      tileElements.push({
        tag: "column_set",
        flex_mode: "flow",
        horizontal_spacing: "6px",
        columns: rowActions.map((btn) => ({
          tag: "column",
          width: "auto",
          elements: [btn],
        })),
      })

      elements.push({
        tag: "column_set",
        background_style: isFailing ? "red-50" : "grey-50",
        columns: [
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            padding: "10px 12px 8px 12px",
            vertical_spacing: "4px",
            elements: tileElements,
          },
        ],
      })
    })
  } else {
    elements.push({
      tag: "table",
      page_size: 5,
      row_height: "low",
      header_style: {
        text_align: "left",
        text_size: "normal",
        background_style: "grey",
        text_color: "grey",
        bold: true,
        lines: 1,
      },
      columns: [
        { name: "id", display_name: "ID", data_type: "text", width: "auto" },
        { name: "name", display_name: "任务", data_type: "text", width: "auto" },
        { name: "cadence", display_name: "周期", data_type: "text", width: "auto" },
        { name: "status", display_name: "状态", data_type: "options", width: "auto" },
        {
          name: "nextRun",
          display_name: "下次运行",
          data_type: "date",
          date_format: "MM/DD HH:mm",
          width: "auto",
        },
      ],
      rows: filteredTasks.map((task) => {
        const fails = task.consecutiveFailures ?? 0
        const statusOpt = isTaskAutoPaused(task)
          ? [{ text: "已熔断", color: "red" }]
          : fails > 0 && task.status === "active"
            ? [{ text: `连败 ${fails}`, color: "red" }]
            : task.status === "active"
              ? [{ text: "运行中", color: "green" }]
              : task.status === "paused"
                ? [{ text: "已暂停", color: "orange" }]
                : [{ text: localizedTaskStatusLabel(task, options.t), color: "neutral" }]
        const nextRunMs = task.nextRunAt?.getTime()
        return {
          id: disarmLarkCardTags(task.id),
          name: disarmLarkCardTags(cleanTaskTitle(task.name)),
          cadence: formatScheduleCadence(task),
          status: statusOpt,
          ...(typeof nextRunMs === "number" && Number.isFinite(nextRunMs)
            ? { nextRun: nextRunMs }
            : {}),
        }
      }),
    })
  }

  elements.push(
    larkNote("快捷命令：新增 `/schedule 30m <提示词>` · 关闭 `/schedule off <完整任务 ID>`")
  )

  return {
    type: "card",
    card: {
      kind: "lark",
      payload: larkCard({
        header: {
          title: "定时任务",
          subtitle: "/tasks",
          icon: LARK_ICON.calendar,
          tone: failedCount > 0 ? "warning" : "info",
          tags: headerTags,
        },
        summary: `定时任务 · ${tasks.length} 个任务（运行中 ${activeCount}）`,
        elements,
      }),
    },
  }
}

/** Green confirmation card rendered when `/schedule` creates a new recurring task. */
export function buildLarkScheduleCreatedCard(
  task: ScheduledTask,
  usedCount: number,
  quota: number,
  options: LarkTasksCardOptions
): MessageSegment {
  const cadence = formatScheduleCadence(task)
  const safeName = cleanTaskTitle(task.name)
  const taskId = disarmLarkCardTags(task.id)
  const prompt =
    typeof task.payload?.prompt === "string" && task.payload.prompt.trim()
      ? task.payload.prompt.trim()
      : safeName
  const { value: actionVal, run } = scheduleControls("created", options)
  const compactTileRow = (
    left: { label: string; value: string },
    right: { label: string; value: string }
  ) => ({
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "8px",
    columns: [left, right].map((field) => ({
      tag: "column",
      width: "weighted",
      weight: 1,
      background_style: "grey-50",
      padding: "8px 10px 8px 10px",
      vertical_spacing: "2px",
      elements: [
        {
          tag: "markdown",
          content: `<font color='grey'>${escapeLarkCardText(field.label)}</font>`,
          text_size: "notation",
        },
        { tag: "markdown", content: field.value, text_size: "notation" },
      ],
    })),
  })
  return {
    type: "card",
    card: {
      kind: "lark",
      payload: larkCard({
        header: {
          title: "已创建定时任务",
          subtitle: `${safeName} · #${taskId}`,
          icon: LARK_ICON.success,
          tone: "success",
          tags: [
            { text: "已激活", tone: "success" },
            { text: cadence, tone: "neutral" },
          ],
        },
        summary: `已创建定时任务 · ${safeName}`,
        elements: [
          compactTileRow(
            {
              label: "执行周期",
              value: `<text_tag color='blue'>${escapeLarkCardText(cadence)}</text_tag>`,
            },
            {
              label: "下次计划运行",
              value: task.nextRunAt ? larkLocalDateTimePair(task.nextRunAt.getTime()) : "—",
            }
          ),
          compactTileRow(
            { label: "任务编号", value: larkInlineCode(task.id) },
            { label: "会话配额", value: `${usedCount} / ${quota}` }
          ),
          {
            tag: "column_set",
            background_style: "grey-50",
            columns: [
              {
                tag: "column",
                width: "weighted",
                weight: 1,
                padding: "10px 12px",
                vertical_spacing: "4px",
                elements: [
                  larkNote("执行提示词"),
                  larkMarkdown(escapeLarkCardText(prompt.slice(0, 400))),
                ],
              },
            ],
          },
          { tag: "hr", margin: "2px 0 0 0" },
          {
            tag: "column_set",
            flex_mode: "flow",
            horizontal_spacing: "8px",
            columns: [
              {
                tag: "column",
                width: "auto",
                elements: [
                  larkButton({
                    text: "立即试跑一次",
                    type: "primary_filled",
                    size: "small",
                    icon: LARK_ICON.resume,
                    ...run(task),
                  }),
                ],
              },
              {
                tag: "column",
                width: "auto",
                elements: [
                  larkButton({
                    text: "查看全部任务",
                    type: "default",
                    size: "small",
                    icon: LARK_ICON.calendar,
                    behaviors: [{ type: "callback", value: actionVal("filter") }],
                  }),
                ],
              },
              {
                tag: "column",
                width: "auto",
                elements: [
                  larkButton({
                    text: "撤销删除",
                    type: "danger_text",
                    size: "small",
                    icon: LARK_ICON.close,
                    confirm: {
                      title: "确认撤销并删除该定时任务？",
                      text: `删除「${safeName.slice(0, 40)}」后将立即停止后续调度。`,
                    },
                    behaviors: [{ type: "callback", value: actionVal("delete", task) }],
                  }),
                ],
              },
            ],
          },
        ],
      }),
    },
  }
}

export interface ExtractedScheduleTaskCallback {
  actionId: string
  surfaceId: string
  componentId: string
  taskAction: "filter" | "run_now" | "pause" | "resume" | "delete"
  payload: Record<string, unknown>
}

/**
 * Extract all `schedule_task` button callbacks from a built `/tasks` or
 * `/schedule` card so `contribution.ts` can persist durable Host callback
 * bindings with `operators` actorScope and topic-exact `conversationKey`.
 */
export function extractScheduleTaskCallbacks(
  segment: MessageSegment
): ExtractedScheduleTaskCallback[] {
  if (segment.type !== "card" || segment.card.kind !== "lark") return []
  const out: ExtractedScheduleTaskCallback[] = []
  const seen = new Set<string>()
  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return
    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }
    const rec = node as Record<string, unknown>
    if (Array.isArray(rec.behaviors)) {
      for (const b of rec.behaviors) {
        if (!b || typeof b !== "object") continue
        const val = (b as { type?: unknown; value?: unknown }).value
        if (
          (b as { type?: unknown }).type === "callback" &&
          val &&
          typeof val === "object" &&
          (val as { action?: unknown }).action === "schedule_task"
        ) {
          const v = val as Record<string, unknown>
          const actionId = typeof v.actionId === "string" ? v.actionId : ""
          const surfaceId = typeof v.surfaceId === "string" ? v.surfaceId : ""
          const componentId = typeof v.componentId === "string" ? v.componentId : ""
          const taskAction = v.taskAction
          if (
            actionId &&
            surfaceId &&
            !seen.has(actionId) &&
            (taskAction === "filter" ||
              taskAction === "run_now" ||
              taskAction === "pause" ||
              taskAction === "resume" ||
              taskAction === "delete")
          ) {
            seen.add(actionId)
            out.push({
              actionId,
              surfaceId,
              componentId: componentId || `task-${taskAction}`,
              taskAction,
              payload: { ...v },
            })
          }
        }
      }
    }
    if (Array.isArray(rec.elements)) walk(rec.elements)
    if (Array.isArray(rec.columns)) walk(rec.columns)
    if (rec.body && typeof rec.body === "object") walk(rec.body)
  }
  walk(segment.card.payload)
  return out
}
