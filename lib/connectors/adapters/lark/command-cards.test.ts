import {
  buildLarkBindNoticeCard,
  buildLarkCommandFrame,
  buildLarkCommandReply,
  buildLarkStatusCard,
  chineseHalf,
  buildLarkScheduleCreatedCard,
  buildLarkTasksCard,
  extractScheduleTaskCallbacks,
} from "./command-cards"
import type { ScheduledTask } from "@/types/scheduler"
import * as R from "@/lib/connectors/commands/render"
import { getRuntimeTranslator, type RuntimeTranslator } from "@/lib/i18n/runtime-translator"
import messages from "@/i18n/messages/zh-CN/scheduler.json"

type Card = {
  header: Record<string, unknown> & { title: { content: string } }
  body: { elements: Array<Record<string, unknown>> }
}

jest.mock("@/stores/settings", () => ({
  useSettingsStore: { getState: () => ({ settings: { language: "zh-CN" } }) },
}))
let t: RuntimeTranslator
beforeAll(async () => {
  t = await getRuntimeTranslator("scheduler")
})

const payload = (segment: ReturnType<typeof buildLarkCommandReply>): Card =>
  (segment as unknown as { card: { payload: Card } }).card.payload

describe("chineseHalf", () => {
  it("keeps the Chinese half of a real pair and of bracketed asides", () => {
    expect(chineseHalf("来源 / source")).toBe("来源")
    expect(chineseHalf("Adapter 默认 / adapter default")).toBe("Adapter 默认")
    expect(chineseHalf("deepseek（bot 默认 / bot default）")).toBe("deepseek（bot 默认）")
  })

  it("leaves text that is not one phrase twice unchanged", () => {
    expect(chineseHalf("会话 / session: 青松")).toBe("会话 / session: 青松")
    expect(chineseHalf("a / b")).toBe("a / b")
    expect(chineseHalf("deepseek-v4-flash")).toBe("deepseek-v4-flash")
  })
})

describe("buildLarkCommandReply", () => {
  it("preserves private-thread session guidance in command cards", () => {
    const card = payload(
      buildLarkCommandReply("new", R.confirmNewSession("Thread", "abc123", true), "applied")
    )
    const text = JSON.stringify(card.body)
    expect(text).toContain("当前话题")
    expect(text).toContain("Thread")
    expect(text).toContain("abc123")
    expect(text).toContain("每条新的顶层消息都会新建独立会话")
    const sessions = payload(
      buildLarkCommandReply(
        "sessions",
        R.renderSessions([{ title: "Legacy", idPrefix: "old123", active: false }], "chat"),
        "applied"
      )
    )
    expect(JSON.stringify(sessions.body)).toContain("本私聊的会话")
    expect(JSON.stringify(sessions.body)).toContain("Legacy")
  })

  it("reads the sessions list into a numbered list that tags the current one", () => {
    const card = payload(
      buildLarkCommandReply(
        "sessions",
        R.renderSessions([
          { title: "周报", idPrefix: "abc123", active: true },
          { title: "排期", idPrefix: "def456", active: false },
        ]),
        "applied"
      )
    )
    expect(card.header).toMatchObject({
      title: { content: "会话列表" },
      subtitle: { content: "/sessions" },
      icon: { token: "history_outlined" },
      template: "wathet",
    })
    const text = JSON.stringify(card.body)
    expect(text).toContain("**会话列表**")
    expect(text).toContain("1. 周报 &#40;abc123&#41; <text_tag color='blue'>当前</text_tag>")
    expect(text).not.toContain("active")
  })

  it("renders /commands as a root-level paginated Card 2.0 table with semantic categories", () => {
    const card = payload(buildLarkCommandReply("commands", R.renderHelp(), "applied"))
    const table = card.body.elements.find((element) => element.tag === "table") as
      | {
          tag: string
          page_size: number
          columns: Array<{ name: string; data_type: string }>
          rows: Array<{ cat: Array<{ text: string; color: string }>; cmd: string; desc: string }>
        }
      | undefined
    expect(table).toBeDefined()
    expect(table!.page_size).toBe(7)
    expect(table!.columns.map((c) => [c.name, c.data_type])).toEqual([
      ["cat", "options"],
      ["cmd", "markdown"],
      ["desc", "text"],
    ])
    const statusRow = table!.rows.find((row) => row.cmd === "`/status`")
    expect(statusRow).toEqual({
      cat: [{ text: "会话", color: "blue" }],
      cmd: "`/status`",
      desc: "查看当前会话设置",
    })
    const modelRow = table!.rows.find((row) => row.cmd.startsWith("`/model` "))
    expect(modelRow?.cat).toEqual([{ text: "配置", color: "purple" }])
    expect(modelRow?.cmd).toContain("<font color='grey'>")
    expect(JSON.stringify(card.header)).toContain(`${table!.rows.length} 条指令`)
    expect(JSON.stringify(card.body)).not.toContain("show current settings")
  })

  it("turns bullet fields into tiles", () => {
    const card = payload(
      buildLarkCommandReply("dir", "• 目录 / dir: /work\n• 项目 / project: app", "applied")
    )
    expect(card.body.elements[0]).toMatchObject({ tag: "column_set", flex_mode: "bisect" })
    expect(JSON.stringify(card.body)).toContain("<font color='grey'>目录</font>")
  })

  it("leads an unknown command with a warning callout and keeps the hint", () => {
    const card = payload(buildLarkCommandReply("frob", R.renderUnknown("frob"), "unknown"))
    expect(card.header).toMatchObject({ title: { content: "未知命令" }, template: "orange" })
    expect(card.body.elements[0]).toMatchObject({
      tag: "column_set",
      background_style: "orange-50",
    })
    expect(JSON.stringify(card.body.elements[0])).toContain("未知命令：/frob")
    expect(JSON.stringify(card.body)).toContain("发送 /help 查看可用命令")
  })

  it("marks a write as done in green", () => {
    const card = payload(
      buildLarkCommandReply("new", "已新建会话 / New session started", "applied")
    )
    expect(card.header).toMatchObject({ title: { content: "新会话" }, template: "green" })
    expect(JSON.stringify(card.body)).toContain("已新建会话")
  })

  it("strips bilingual English fragments from /status summary and enabledRules", () => {
    const card = payload(
      buildLarkStatusCard({
        sessionTitle: "研发群",
        sessionIdPrefix: "abc123",
        behaviour: "自动回复 / auto",
        model: "claude-sonnet-4-6（会话覆盖 / conversation override）",
        reasoning: "中 / medium",
        approvalMode: "需审批 / prompt",
        character: "架构师",
        team: "—",
        provider: "Anthropic",
        characterTeam: "—",
        workflow: "—",
        routeSource: "会话覆盖 / conversation override",
        matchedRule: "默认",
        responseAdapter: "lark-main",
        mode: "auto",
        enabledRules: ["1. 角色 / character: 架构师（会话覆盖 / conversation override）"],
      })
    )
    const json = JSON.stringify(card)
    expect(json).not.toContain("conversation override")
    expect(json).not.toContain("角色 / character")
    expect(json).toContain("角色: 架构师")
  })
})

describe("buildLarkCommandFrame", () => {
  it("puts an icon on the header by tone unless one is given", () => {
    expect(buildLarkCommandFrame("x", [], "warning")).toMatchObject({
      header: { template: "orange", icon: { token: "warning_outlined" } },
    })
    expect(buildLarkCommandFrame("x", [], "info", { icon: "robot_outlined" })).toMatchObject({
      header: { icon: { token: "robot_outlined" } },
    })
  })
})

describe("buildLarkStatusCard", () => {
  const view: R.StatusView = {
    behaviour: "assistant",
    mode: "auto",
    model: "deepseek-v4-flash（bot 默认 / bot default）",
    provider: "deepseek",
    character: "默认 / default",
    reasoning: "默认 / default",
    approvalMode: "prompt",
    team: "无 / none",
    characterTeam: "无 / none",
    workflow: "无 / none",
    routeSource: "Adapter 默认 / adapter default",
    matchedRule: "无 / none",
    responseAdapter: "lark-1（接收 Adapter / receiving adapter）",
    enabledRules: ["1. vip (r1) → team:t1"],
    sessionTitle: "飞书私聊",
    sessionIdPrefix: "abc123",
  }

  it("shows the settings as tiles and folds the routing away", () => {
    const card = payload(buildLarkStatusCard(view))
    expect(card.header).toMatchObject({
      title: { content: "会话状态" },
      subtitle: { content: "飞书私聊 · abc123" },
    })
    const text = JSON.stringify(card.body)
    expect(text).toContain("deepseek-v4-flash（bot 默认）")
    expect(text).toContain("<font color='grey'>团队</font>")
    expect(text).not.toContain("bot default")
    const panel = card.body.elements.find((element) => element.tag === "collapsible_panel")
    expect(panel).toMatchObject({ expanded: false })
    expect(JSON.stringify(panel)).toContain("1. vip &#40;r1&#41; → team:t1")
    expect(JSON.stringify(panel)).toContain("Adapter 默认")
  })
})

describe("buildLarkBindNoticeCard", () => {
  it("shows the code large, escaped, with what to do next", () => {
    const card = payload(buildLarkBindNoticeCard("fb_6c93eq9g"))
    expect(card.header).toMatchObject({ title: { content: "需要先关联账号" }, template: "orange" })
    const text = JSON.stringify(card.body)
    expect(text).toContain('"content":"**fb&#95;6c93eq9g**","text_size":"heading-2"')
    expect(text).toContain("请把下面的绑定码发给管理员")
    expect(text).toContain("Ask your administrator to approve bind code")
  })
})

describe("buildLarkTasksCard & buildLarkScheduleCreatedCard", () => {
  const sampleTask = (over: Partial<ScheduledTask> = {}): ScheduledTask => ({
    id: "tsk_84a19f00",
    name: "IM: 每日汇总昨日 CI 失败与待办 PR",
    type: "connection:scheduled:digest",
    trigger: { type: "cron", cronExpression: "30 9 * * *" },
    payload: { prompt: "汇总昨日 CI 失败与待办 PR" },
    config: { timeout: 60_000, maxRetries: 0, retryDelay: 1_000, runMissedOnStartup: true },
    notification: { onStart: false, onComplete: false, onError: true },
    status: "active",
    runCount: 7,
    successCount: 5,
    failureCount: 2,
    consecutiveFailures: 2,
    lastError: "ETIMEDOUT connecting to metrics",
    nextRunAt: new Date("2026-12-09T01:30:00.000Z"),
    createdAt: new Date("2026-12-01T00:00:00.000Z"),
    updatedAt: new Date("2026-12-08T00:00:00.000Z"),
    ...over,
  })

  it("T121 keeps the reviewed task revision and conversation off the wire and separates redraws", () => {
    const task = sampleTask({ definitionRevision: "private-version" })
    const key = "lark:adapter:private-room"
    const render = () => [
      buildLarkTasksCard([task], 8, { conversationKey: key, t }),
      buildLarkScheduleCreatedCard(task, 1, 8, { conversationKey: key, t }),
    ]
    const cards = render()
    const controls = [...cards, ...render()].flatMap(extractScheduleTaskCallbacks)
    expect(controls.length).toBeGreaterThan(0)
    expect(new Set(controls.map((button) => button.actionId)).size).toBe(controls.length)
    expect(JSON.stringify(cards)).not.toContain("private-version")
    expect(JSON.stringify(cards)).not.toContain(key)
    expect(JSON.stringify(controls)).not.toContain(task.id)
  })

  it("renders a guided empty card when no scheduled tasks exist", () => {
    const card = payload(buildLarkTasksCard([], 8, { t }))
    expect(card.header).toMatchObject({ title: { content: "定时任务" }, template: "wathet" })
    const text = JSON.stringify(card.body)
    expect(text).toContain("/schedule 30m")
    expect(text).not.toContain("cognia://")
  })

  it("T130 shows the deadline as an unambiguous UTC instant in a localized Lark card", () => {
    const task = sampleTask({
      status: "expired",
      endAt: new Date("2021-11-07T05:30:00.123Z"),
      nextRunAt: undefined,
    })
    const card = buildLarkTasksCard([task], 8, { t })
    expect(JSON.stringify(card)).toContain("截止时间为 2021-11-07 05:30:00.123 UTC。")
  })

  it("T130 confirms the actual limit and consequence on an expired recurring task", () => {
    const task = sampleTask({
      status: "expired",
      config: { ...sampleTask().config, maxRuns: 7 },
      nextRunAt: undefined,
      consecutiveFailures: 0,
    })
    const card = buildLarkTasksCard([task], 8, { t })
    const confirmations: unknown[] = []
    const contents = JSON.stringify(card, (_, element) => {
      if (element?.tag === "button" && element.behaviors[0]?.value?.taskAction === "run_now")
        confirmations.push(element.confirm)
      return element
    })
    expect(contents).not.toContain("一次性")
    expect(contents).toContain(messages.statuses.expired)
    expect(confirmations).toMatchObject([
      {
        title: { content: expect.stringContaining("每日汇总") },
        text: {
          content: [
            t("manualException.target", { id: task.id }),
            messages.manualException.limit,
            messages.manualException.effect,
          ].join(" "),
        },
      },
    ])
    const run = extractScheduleTaskCallbacks(card).find(
      (control) => control.taskAction === "run_now"
    )!
    expect(run.payload).not.toHaveProperty("manualException")
  })

  it("renders 1-4 tasks with local_datetime, cadence, health dots, and failure callout", () => {
    const card = payload(buildLarkTasksCard([sampleTask()], 8, { t }))
    expect(card.header).toMatchObject({ template: "orange" })
    const text = JSON.stringify(card.body)
    expect(text).toContain("每天 09:30")
    expect(text).toContain("tsk_84a19f00")
    expect(text).not.toContain("序号或")
    expect(text).toContain("local_datetime millisecond=")
    expect(text).toContain("连败 2 次")
    expect(text).toContain("ETIMEDOUT connecting to metrics")
    expect(text).toContain("<font color='green'>●</font>")
    expect(text).not.toContain("cognia://")
  })

  it("switches to a native Card 2.0 table with date/options columns for 5+ tasks", () => {
    const many = Array.from({ length: 5 }, (_, i) =>
      sampleTask({
        id: `tsk_${i}`,
        name: `IM: Task ${i + 1}`,
        consecutiveFailures: 0,
        lastError: undefined,
        trigger: { type: "interval", intervalMs: 1_800_000 },
      })
    )
    const card = payload(buildLarkTasksCard(many, 8, { t }))
    const table = card.body.elements.find((el) => el.tag === "table")
    expect(table).toBeDefined()
    expect(JSON.stringify(table)).toContain('"data_type":"options"')
    expect(JSON.stringify(table)).toContain('"data_type":"date"')
    expect(JSON.stringify(table)).toContain("tsk_4")
    expect(JSON.stringify(table)).toContain("每 30 分钟")
  })

  it("renders a green confirmation card with local_datetime and interactive run/list/undo controls when a task is created", () => {
    const card = payload(
      buildLarkScheduleCreatedCard(sampleTask({ consecutiveFailures: 0 }), 2, 8, {
        conversationKey: "lark:adp:oc_1",
        t,
      })
    )
    expect(card.header).toMatchObject({ title: { content: "已创建定时任务" }, template: "green" })
    const text = JSON.stringify(card.body)
    expect(text).toContain("每天 09:30")
    expect(text).toContain("2 / 8")
    expect(text).toContain("local_datetime millisecond=")
    expect(text).toContain("立即试跑一次")
    expect(text).toContain("查看全部任务")
    expect(text).toContain("撤销删除")
    expect(text).toContain("`tsk_84a19f00`")
    expect(text).toContain('"source":"schedule_created"')
  })
})

describe("buildLarkTasksCard interactive controls", () => {
  it("keeps a way back to all tasks after the last filtered match is deleted", () => {
    const remaining = {
      id: "still-here",
      name: "digest",
      status: "active",
      trigger: { type: "interval", intervalMs: 1800000 },
      payload: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    const card = buildLarkTasksCard([remaining as never], 8, {
      t,
      filter: "paused",
      conversationKey: "lark:adp:oc_1",
      step: 3,
    })
    expect(extractScheduleTaskCallbacks(card)).toContainEqual(
      expect.objectContaining({
        taskAction: "filter",
        payload: expect.objectContaining({ filter: "all" }),
      })
    )
  })
  it("renders status filter tabs and per-row run/pause/confirm-delete callbacks", () => {
    const baseTask = (id: string, name: string, status: "active" | "paused", fails = 0) => ({
      id,
      name,
      status,
      trigger: { type: "interval" as const, intervalMs: 1_800_000 },
      payload: { prompt: name },
      runCount: 7,
      successCount: 7 - fails,
      failureCount: fails,
      consecutiveFailures: fails,
      lastError: fails > 0 ? "504 timeout" : undefined,
      nextRunAt: new Date(1765243800000),
      createdAt: new Date(1765157400000),
      updatedAt: new Date(1765157400000),
    })
    const seg = buildLarkTasksCard(
      [
        baseTask("task-1", "IM: 每日汇总 CI", "active", 0) as never,
        baseTask("task-2", "IM: 网关巡检", "active", 2) as never,
      ],
      8,
      { filter: "error", conversationKey: "lark:adp:oc_1", step: 2, t }
    )
    const json = JSON.stringify((seg as { card: { payload: unknown } }).card.payload)
    expect(json).toContain('"action":"schedule_task"')
    expect(json).toContain("全部 2")
    expect(json).toContain("异常/熔断 1")
    expect(json).toContain("立即重试")
    expect(json).toContain("确认删除该定时任务？")
    expect(json).not.toContain("每日汇总 CI")
  })

  it("renders localized auto-paused circuit breaker and expired one-shot actions cleanly", () => {
    const autoPausedTask = {
      id: "task-ap",
      name: "IM: 依赖漏洞同步",
      status: "paused" as const,
      lastTerminalReason: "auto-paused" as const,
      config: { pauseAfterConsecutiveFailures: 3 },
      trigger: { type: "cron" as const, cronExpression: "30 10 * * 1" },
      payload: { prompt: "audit" },
      runCount: 5,
      successCount: 2,
      failureCount: 3,
      consecutiveFailures: 3,
      lastError: "Token expired",
      createdAt: new Date(1765157400000),
      updatedAt: new Date(1765157400000),
    }
    const expiredTask = {
      id: "task-exp",
      name: "IM: 发版一次性冒烟",
      status: "expired" as const,
      trigger: { type: "once" as const, runAt: new Date(1765157400000) },
      payload: { prompt: "smoke" },
      runCount: 1,
      successCount: 1,
      failureCount: 0,
      consecutiveFailures: 0,
      createdAt: new Date(1765157400000),
      updatedAt: new Date(1765157400000),
    }
    const seg = buildLarkTasksCard([autoPausedTask as never, expiredTask as never], 10, {
      t,
      conversationKey: "lark:adp:oc_1",
    })
    const json = JSON.stringify((seg as { card: { payload: unknown } }).card.payload)
    expect(json).toContain("已自动熔断 3/3")
    expect(json).toContain("恢复并重置计数")
    expect(json).toContain("一次性已结束")
    expect(json).toContain("再次运行")
    expect(json).toContain("清理")
    expect(json).not.toContain('"expired"')
    const extracted = extractScheduleTaskCallbacks(seg)
    expect(extracted.map((cb) => cb.taskAction)).toEqual(
      expect.arrayContaining(["filter", "resume", "run_now", "delete"])
    )
  })

  it("redacts leaking PII from task name and lastError before rendering the card", () => {
    const task = {
      id: "task-pii",
      name: "IM: Email alice@secret-corp.example",
      status: "active",
      trigger: { type: "interval" as const, intervalMs: 1_800_000 },
      payload: { prompt: "x" },
      runCount: 1,
      successCount: 0,
      failureCount: 1,
      consecutiveFailures: 1,
      lastError: "auth failed with sk-ant-secretkey1234567890abcdef for alice@secret-corp.example",
      nextRunAt: new Date(1765243800000),
      createdAt: new Date(1765157400000),
      updatedAt: new Date(1765157400000),
    }
    const seg = buildLarkTasksCard([task as never], 8, { conversationKey: "lark:adp:oc_1", t })
    const json = JSON.stringify((seg as { card: { payload: unknown } }).card.payload)
    expect(json).not.toContain("alice@secret-corp.example")
    expect(json).not.toContain("sk-ant-secretkey1234567890abcdef")
  })
})
