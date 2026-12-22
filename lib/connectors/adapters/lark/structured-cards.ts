/**
 * Dedicated Feishu Card JSON 2.0 renderers for structured A2UI surfaces
 * (Plan approvals, Issue lifecycle, GitHub/GitLab forge cards, and structured
 * notification pushes).
 *
 * Every renderer here:
 * - Strictly obeys Feishu Card JSON 2.0 placement rules (`form` and `table`
 *   are ONLY emitted at root `body.elements`, never nested in containers).
 * - Disarms `<at ...>` mentions and escapes untrusted markdown/plain text.
 * - Reuses `card.ts`'s `callback(node)` helper so every interactive button
 *   registers its exact `ConnectorBus` callback binding without duplication.
 */

import type { A2UIWalkNode } from "@/lib/connectors/adapters/_shared/a2ui-mapper"
import type { A2UISegmentContent } from "@cognia/plugin-contract/types/connectors/segment"
import {
  LARK_ICON,
  disarmLarkCardTags,
  escapeLarkCardText,
  larkButton,
  larkCallout,
  larkCard,
  larkCollapsiblePanel,
  larkInlineCode,
  larkInteractiveContainer,
  larkMarkdown,
  larkNote,
  larkSidebarUrl,
  resolveLarkWebUrl,
  type LarkCardTone,
  type LarkHeaderTag,
  type LarkIcon,
} from "./card-kit"
import {
  renderForgeToolApprovalCard,
  renderGenericNotificationCard,
  renderPrStatusCard,
  renderSchedulerEventCard,
  renderStackDeliveryCard,
} from "./forge-cards"
import {
  renderHelpOnboardingCard,
  renderMediaGrantCard,
  renderRoomHandoffCard,
  renderSkillConfirmCard,
  renderWorkflowApprovalCard,
} from "./hitl-cards"

export interface StructuredLarkCardContext {
  surfaceId: string
  surface: A2UISegmentContent
  nodes: ReadonlyMap<string, A2UIWalkNode>
  callback: (
    node: A2UIWalkNode,
    extra?: Record<string, unknown>
  ) => Promise<Array<Record<string, unknown>>>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function safeHttpUrl(url: string | undefined): string | undefined {
  return resolveLarkWebUrl(url)
}

/** 2-column or 3-column compact metadata tile row (`flex_mode: "none"` keeps mobile crisp). */
export function larkCompactTileRow(
  items: ReadonlyArray<{ label: string; value: string }>
): Record<string, unknown> {
  return {
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "8px",
    columns: items.map((field) => ({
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
  }
}

function extractPlanPreview(planText: string): { lead: string; rest?: string } {
  const safe = disarmLarkCardTags(planText.trim())
  const lines = safe.split(/\r?\n/)
  if (safe.length <= 520 && lines.length <= 9) {
    return { lead: safe }
  }
  const headLines: string[] = []
  let charCount = 0
  for (const line of lines) {
    if (headLines.length >= 8 || charCount + line.length > 480) break
    headLines.push(line)
    charCount += line.length + 1
  }
  if (headLines.length === 0) {
    return { lead: safe.slice(0, 480), rest: safe.slice(480).trim() || undefined }
  }
  const lead = headLines.join("\n")
  const rest = lines.slice(headLines.length).join("\n").trim()
  return { lead, ...(rest ? { rest } : {}) }
}

/**
 * Squad Plan Gate approval card (`plan_approve:` / `dataModel.kind === "squad_plan_approval"`).
 * Uses a single root-level Card JSON 2.0 `form` so feedback travels directly into
 * `ConnectorBus`'s `plan_approve` short-circuit (`event.payload.feedback`).
 */
async function renderSquadPlanApprovalCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const approveNode = ctx.nodes.get("approve")
  const rejectNode = ctx.nodes.get("reject")
  if (!approveNode || !rejectNode) return null

  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const objective =
    str(dm.objective).trim() ||
    str(ctx.surface.title)
      .replace(/^计划待批准\s*\/\s*Plan awaiting approval:\s*/i, "")
      .trim() ||
    "团队执行计划"
  const revision = typeof dm.revision === "number" && dm.revision >= 1 ? dm.revision : 1
  const riskReason = str(dm.riskReason).trim()
  const operatorOnly = dm.operatorOnly === true
  const truncated = dm.truncated === true
  const planText =
    str(dm.planText).trim() || str(ctx.nodes.get("plan")?.raw.text).trim() || "（无计划正文）"

  const tags: LarkHeaderTag[] = [{ text: `第 ${revision} 版`, tone: "warning" }]
  if (riskReason) tags.push({ text: "风险门禁", tone: "danger" })
  if (operatorOnly) tags.push({ text: "仅操作员", tone: "neutral" })

  const elements: Record<string, unknown>[] = []
  if (riskReason || operatorOnly) {
    const notices: string[] = []
    if (riskReason) {
      notices.push(
        `**风险提示** · 此运行涉及 ${escapeLarkCardText(disarmLarkCardTags(riskReason))}，需人工确认后执行。`
      )
    }
    if (operatorOnly) {
      notices.push("当前会话处于草稿审批模式，仅操作员可批准此计划。")
    }
    elements.push(larkCallout(notices.join("\n"), "warning", LARK_ICON.warning))
  }

  const { lead, rest } = extractPlanPreview(planText)
  elements.push({
    tag: "column_set",
    background_style: "grey-50",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        padding: "10px 12px",
        vertical_spacing: "4px",
        elements: [larkNote("计划方案摘要"), larkMarkdown(lead)],
      },
    ],
  })

  if (rest) {
    elements.push(
      larkCollapsiblePanel({
        title: "展开完整计划方案",
        expanded: false,
        borderless: true,
        backgroundColor: "grey-50",
        elements: [larkMarkdown(rest)],
      })
    )
  }

  if (truncated) {
    elements.push(larkNote("计划正文较长，已截断展示；完整内容可在工作台查看。"))
  }

  const approveBehaviors = await ctx.callback(approveNode)
  const rejectBehaviors = await ctx.callback(rejectNode)

  // Strictly root-level Card JSON 2.0 `form` — never nested inside containers.
  elements.push({
    tag: "form",
    name: "squad_plan_approval_form",
    vertical_spacing: "8px",
    elements: [
      {
        tag: "input",
        name: "feedback",
        width: "fill",
        placeholder: {
          tag: "plain_text",
          content: "可选：填写修改意见（点击「退回重规划」后将直接送回负责人修订）",
        },
      },
      {
        tag: "column_set",
        flex_mode: "none",
        horizontal_spacing: "8px",
        columns: [
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              larkButton({
                name: "squad_plan_approve",
                text: "批准并执行",
                type: "primary_filled",
                size: "small",
                width: "fill",
                icon: LARK_ICON.done,
                formActionType: "submit",
                behaviors: approveBehaviors,
              }),
            ],
          },
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              larkButton({
                name: "squad_plan_reject",
                text: "退回重规划",
                type: "danger_text",
                size: "small",
                width: "fill",
                icon: LARK_ICON.close,
                formActionType: "submit",
                behaviors: rejectBehaviors,
              }),
            ],
          },
        ],
      },
    ],
  })

  return larkCard({
    widthMode: "fill",
    header: {
      title: `计划待审批 · ${objective}`,
      subtitle: `第 ${revision} 轮方案${operatorOnly ? " · 操作员审批" : ""}`,
      icon: LARK_ICON.approval,
      tone: "warning",
      tags: tags.slice(0, 3),
    },
    summary: `计划待审批 · ${objective}`,
    elements,
  })
}

const PLAN_STEP_KIND_META: Record<string, { label: string; color: string }> = {
  agent_turn: { label: "对话", color: "blue" },
  teammate_dispatch: { label: "小队", color: "purple" },
  tool_call: { label: "工具", color: "neutral" },
  mcp_tool_call: { label: "MCP", color: "neutral" },
  sub_workflow: { label: "工作流", color: "turquoise" },
  approval_gate: { label: "审批门", color: "orange" },
  editor_review: { label: "Diff 审查", color: "orange" },
}

const PLAN_STRATEGY_LABEL: Record<string, string> = {
  in_session: "会话内逐步执行",
  orchestrated: "工作流编排执行",
  auto: "自适应混合执行",
}

/**
 * Single-Agent Plan Mode (`AgentPlan`) approval card pushed via Notification Center.
 * Mirrors desktop `plan-approval-card.tsx`: structured step list with step-kind pills,
 * collapsible markdown plan document, root-level `form` with `resumeMode` selector,
 * optional `feedback`, and 3-way Approve / Keep Planning / confirmed Reject buttons.
 */
async function renderAgentPlanApprovalCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const approveNode = ctx.nodes.get("action_approve")
  const keepNode = ctx.nodes.get("action_keep_planning")
  const rejectNode = ctx.nodes.get("action_reject")
  if (!approveNode || !rejectNode) return null

  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const title = str(dm.title).trim() || str(ctx.surface.title) || "执行计划"
  const description = str(dm.description).trim()
  const executionMode = str(dm.executionMode) || "auto"
  const strategyLabel = PLAN_STRATEGY_LABEL[executionMode] ?? "计划模式"
  const totalSteps = typeof dm.totalSteps === "number" && dm.totalSteps > 0 ? dm.totalSteps : 0
  const rawSteps = Array.isArray(dm.steps) ? dm.steps.filter(isRecord) : []
  const stepCount = totalSteps || rawSteps.length
  const planText = str(dm.planText).trim()
  const planTruncated = dm.planTruncated === true

  const elements: Record<string, unknown>[] = []
  if (description) {
    elements.push(larkMarkdown(escapeLarkCardText(disarmLarkCardTags(description))))
  }

  if (rawSteps.length > 0) {
    const stepLines = rawSteps.map((step, idx) => {
      const kindMeta = PLAN_STEP_KIND_META[str(step.kind)] ?? { label: "步骤", color: "neutral" }
      const stepTitle = escapeLarkCardText(disarmLarkCardTags(str(step.title) || `步骤 ${idx + 1}`))
      return `${idx + 1}. <text_tag color='${kindMeta.color}'>${kindMeta.label}</text_tag> ${stepTitle}`
    })
    if (stepCount > rawSteps.length) {
      stepLines.push(`<font color='grey'>… 另有 ${stepCount - rawSteps.length} 个步骤</font>`)
    }
    elements.push({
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
            larkNote(`执行步骤（共 ${stepCount} 步）`),
            larkMarkdown(stepLines.join("\n"), { text_size: "notation" }),
          ],
        },
      ],
    })
  }

  if (planText) {
    elements.push(
      larkCollapsiblePanel({
        title: planTruncated ? "展开计划文档（已节选）" : "展开完整计划文档",
        expanded: rawSteps.length === 0,
        borderless: true,
        backgroundColor: "grey-50",
        elements: [larkMarkdown(disarmLarkCardTags(planText))],
      })
    )
  }

  const approveBehaviors = await ctx.callback(approveNode)
  const keepBehaviors = keepNode ? await ctx.callback(keepNode) : undefined
  const rejectBehaviors = await ctx.callback(rejectNode)

  // Strictly root-level Card JSON 2.0 `form`:
  // Put [批准并执行 | 继续完善] on a clean 2-col row so 375px mobile never clips,
  // and place destructive [拒绝计划] on its own row below.
  const primaryRowCols: Record<string, unknown>[] = [
    {
      tag: "column",
      width: "weighted",
      weight: 1,
      elements: [
        larkButton({
          name: "agent_plan_approve",
          text: "批准并执行",
          type: "primary_filled",
          size: "small",
          width: "fill",
          icon: LARK_ICON.done,
          formActionType: "submit",
          behaviors: approveBehaviors,
        }),
      ],
    },
  ]

  if (keepBehaviors) {
    primaryRowCols.push({
      tag: "column",
      width: "weighted",
      weight: 1,
      elements: [
        larkButton({
          name: "agent_plan_keep",
          text: "继续完善",
          type: "default",
          size: "small",
          width: "fill",
          formActionType: "submit",
          behaviors: keepBehaviors,
        }),
      ],
    })
  }

  const rejectButton = larkButton({
    name: "agent_plan_reject",
    text: "拒绝计划",
    type: "danger_text",
    size: "small",
    width: "fill",
    icon: LARK_ICON.close,
    formActionType: "submit",
    confirm: {
      title: "确认拒绝此执行计划？",
      text: "拒绝后该计划将被终止标记为已拒绝；如仅需修改方案，请选择「继续完善」。",
    },
    behaviors: rejectBehaviors,
  })

  elements.push({
    tag: "form",
    name: "agent_plan_approval_form",
    vertical_spacing: "8px",
    elements: [
      {
        tag: "select_static",
        name: "resumeMode",
        width: "fill",
        initial_option: "acceptEdits",
        placeholder: { tag: "plain_text", content: "选择批准后的执行权限模式" },
        options: [
          {
            text: { tag: "plain_text", content: "自动接受文件编辑（推荐）" },
            value: "acceptEdits",
          },
          {
            text: { tag: "plain_text", content: "逐步确认每次编辑" },
            value: "default",
          },
          {
            text: { tag: "plain_text", content: "全自动执行（免逐步确认）" },
            value: "auto",
          },
        ],
      },
      {
        tag: "input",
        name: "feedback",
        width: "fill",
        placeholder: {
          tag: "plain_text",
          content: "可选：填写修改意见（选「继续完善」将保留草稿并附此意见）",
        },
      },
      {
        tag: "column_set",
        flex_mode: "none",
        horizontal_spacing: "8px",
        columns: primaryRowCols,
      },
      rejectButton,
    ],
  })

  const openHref = safeHttpUrl(str(ctx.nodes.get("open")?.raw.href))
  if (openHref) {
    elements.push({ tag: "hr", margin: "2px 0 0 0" })
    elements.push({
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "8px",
      margin: "-2px 0 -4px 0",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "center",
          elements: [larkNote("单 Agent 计划模式 · 可在工作台编辑完整步骤")],
        },
        {
          tag: "column",
          width: "auto",
          horizontal_align: "right",
          vertical_align: "center",
          elements: [
            larkButton({
              text: "打开工作台",
              type: "text",
              size: "tiny",
              icon: LARK_ICON.link,
              behaviors: [{ type: "open_url", default_url: larkSidebarUrl(openHref) }],
            }),
          ],
        },
      ],
    })
  }

  return larkCard({
    widthMode: "fill",
    header: {
      title: `执行计划待确认 · ${title}`,
      subtitle: `${stepCount > 0 ? `${stepCount} 个步骤 · ` : ""}${strategyLabel}`,
      icon: LARK_ICON.approval,
      tone: "warning",
      tags: [
        { text: "待审批", tone: "warning" },
        ...(stepCount > 0 ? [{ text: `${stepCount} 步`, tone: "info" as LarkCardTone }] : []),
      ],
    },
    summary: `执行计划待确认 · ${title}`,
    elements,
  })
}

const ISSUE_STATUS_STYLE: Record<
  string,
  {
    label: string
    tagColor: string
    tone: LarkCardTone
    icon: LarkIcon
    moveVerb: string
  }
> = {
  backlog: {
    label: "暂存",
    tagColor: "neutral",
    tone: "neutral",
    icon: LARK_ICON.todo,
    moveVerb: "暂存 Backlog",
  },
  todo: {
    label: "待办",
    tagColor: "blue",
    tone: "info",
    icon: LARK_ICON.todo,
    moveVerb: "移入待办",
  },
  in_progress: {
    label: "进行中",
    tagColor: "turquoise",
    tone: "info",
    icon: LARK_ICON.waiting,
    moveVerb: "移入进行中",
  },
  in_review: {
    label: "待审核",
    tagColor: "orange",
    tone: "warning",
    icon: LARK_ICON.approval,
    moveVerb: "提交审核",
  },
  done: {
    label: "已完成",
    tagColor: "green",
    tone: "success",
    icon: LARK_ICON.success,
    moveVerb: "标记完成",
  },
  canceled: {
    label: "已取消",
    tagColor: "neutral",
    tone: "neutral",
    icon: LARK_ICON.stop,
    moveVerb: "取消 Issue",
  },
}

const ISSUE_PRIORITY_STYLE: Record<
  string,
  { label: string; tagColor: string; headerTone?: LarkCardTone }
> = {
  urgent: { label: "紧急 · Urgent", tagColor: "red", headerTone: "danger" },
  high: { label: "高优 · High", tagColor: "orange", headerTone: "warning" },
  medium: { label: "中 · Medium", tagColor: "blue" },
  low: { label: "低 · Low", tagColor: "neutral" },
  none: { label: "无优先级", tagColor: "neutral" },
}

const ISSUE_ENGINE_META: Record<string, { title: string; desc: string; recommended?: boolean }> = {
  "agent-task": {
    title: "单智能体 · Single Agent",
    desc: "由单个 Agent 直接在当前工作区分析代码并提交修复，响应最快。",
    recommended: true,
  },
  "agent-team": {
    title: "多智能体小队 · Agent Team",
    desc: "自动拆解任务并并行协作，适合跨模块改动与需要计划审批的复杂任务。",
  },
  "github-loop": {
    title: "GitHub 自动循环 · GitHub Loop",
    desc: "联动关联的 GitHub Issue / PR，在远端分支完成修复并自动回写状态。",
  },
}

function formatPrPill(prRef: Record<string, unknown>): {
  prTag?: LarkHeaderTag
  ciTag?: LarkHeaderTag
  tileValue: string
  prNumber?: string
  url?: string
} {
  const externalId = str(prRef.externalId)
  const label = str(prRef.label)
  const prNumMatch = /#(\d+)$/.exec(externalId) ?? /#(\d+)/.exec(label)
  const prNumber = prNumMatch?.[1]
  const prShort = prNumber ? `PR #${prNumber}` : label || externalId || "PR"
  const prState = str(prRef.prState)
  const ciState = str(prRef.ciState)

  const prStateColor = prState === "merged" ? "purple" : prState === "closed" ? "neutral" : "blue"
  const prStateLabel = prState === "merged" ? "Merged" : prState === "closed" ? "Closed" : "Open"
  const ciColor = ciState === "passing" ? "green" : ciState === "failing" ? "red" : "blue"
  const ciLabel = ciState === "passing" ? "CI ✓" : ciState === "failing" ? "CI ✕" : "CI 运行中"

  const parts = [
    `<text_tag color='${prStateColor}'>${escapeLarkCardText(prShort)} ${prStateLabel}</text_tag>`,
  ]
  if (ciState) parts.push(`<text_tag color='${ciColor}'>${ciLabel}</text_tag>`)

  return {
    prTag: {
      text: prState === "merged" ? `${prShort} Merged` : prShort,
      tone: "info",
    },
    ...(ciState
      ? {
          ciTag: {
            text:
              ciState === "passing" ? "CI 通过" : ciState === "failing" ? "CI 失败" : "CI 运行中",
            tone: (ciState === "passing"
              ? "success"
              : ciState === "failing"
                ? "danger"
                : "info") as LarkCardTone,
          },
        }
      : {}),
    tileValue: parts.join(" "),
    ...(prNumber ? { prNumber } : {}),
    ...(safeHttpUrl(str(prRef.url)) ? { url: safeHttpUrl(str(prRef.url)) } : {}),
  }
}

/** Issue Detail & 7-state Lifecycle Card (`issue_detail`). */
async function renderIssueDetailCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const issue = isRecord(dm.issue) ? dm.issue : null
  if (!issue) return null

  const identifier = str(issue.identifier) || "ISSUE"
  const title = str(issue.title) || str(ctx.surface.title)
  const description = str(issue.description).trim()
  const status = str(issue.status) || "todo"
  const priority = str(issue.priority) || "none"
  const isTriage = str(issue.triage) === "pending"
  const runActive = dm.runActive === true
  const acceptancePending = dm.acceptancePending === true
  const project = isRecord(dm.project) ? dm.project : null
  const assignee = isRecord(issue.assignee) ? issue.assignee : null
  const githubRef = isRecord(issue.githubRef) ? issue.githubRef : null
  const prRef = isRecord(issue.prRef) ? issue.prRef : null
  const moveTargets = Array.isArray(dm.moveTargets)
    ? dm.moveTargets.filter((v): v is string => typeof v === "string")
    : []
  const openHref = safeHttpUrl(str(dm.openHref) || str(ctx.nodes.get("open")?.raw.href))

  const statusStyle: {
    label: string
    tagColor: string
    tone: LarkCardTone
    icon: LarkIcon
  } = isTriage
    ? {
        label: "待分诊",
        tagColor: "orange",
        tone: "warning",
        icon: LARK_ICON.warning,
      }
    : runActive
      ? {
          label: "运行中",
          tagColor: "turquoise",
          tone: "info",
          icon: LARK_ICON.waiting,
        }
      : (ISSUE_STATUS_STYLE[status] ?? ISSUE_STATUS_STYLE.todo)

  const priorityStyle = ISSUE_PRIORITY_STYLE[priority] ?? ISSUE_PRIORITY_STYLE.none
  const prMeta = prRef ? formatPrPill(prRef) : undefined

  const headerTags: LarkHeaderTag[] = [{ text: statusStyle.label, tone: statusStyle.tone }]
  if (prMeta?.prTag) headerTags.push(prMeta.prTag)
  if (prMeta?.ciTag) headerTags.push(prMeta.ciTag)
  else if (priorityStyle.headerTone && status !== "done" && status !== "canceled") {
    headerTags.push({
      text: priority === "urgent" ? "紧急" : "高优先级",
      tone: priorityStyle.headerTone,
    })
  }

  const assigneeKind = str(assignee?.kind)
  const assigneeIcon = assigneeKind === "team" ? "👥 " : assigneeKind === "agent" ? "🤖 " : ""
  const assigneeValue = assignee
    ? `${assigneeIcon}${escapeLarkCardText(disarmLarkCardTags(str(assignee.label) || "已分配"))}`
    : "<font color='grey'>未分配</font>"
  const projectValue = project
    ? `${larkInlineCode(str(project.key))} · ${escapeLarkCardText(disarmLarkCardTags(str(project.name)))}`
    : "<font color='grey'>默认项目</font>"

  const elements: Record<string, unknown>[] = [
    larkCompactTileRow([
      {
        label: "状态",
        value: `<text_tag color='${statusStyle.tagColor}'>${statusStyle.label}</text_tag>`,
      },
      {
        label: "优先级",
        value: `<text_tag color='${priorityStyle.tagColor}'>${priorityStyle.label}</text_tag>`,
      },
    ]),
    larkCompactTileRow([
      { label: "负责人", value: assigneeValue },
      { label: "所属项目", value: projectValue },
    ]),
  ]

  if (githubRef || prMeta) {
    const ghNum =
      typeof githubRef?.number === "number" ? String(githubRef.number) : str(githubRef?.number)
    const ghShortRepo =
      str(githubRef?.repoFullName).split("/").pop() || str(githubRef?.repoFullName)
    const ghText = githubRef
      ? larkInlineCode(`${ghShortRepo}#${ghNum}`)
      : "<font color='grey'>—</font>"
    elements.push(
      larkCompactTileRow([
        { label: "关联 GitHub", value: ghText },
        { label: "关联 PR / CI", value: prMeta?.tileValue ?? "<font color='grey'>暂无 PR</font>" },
      ])
    )
  }

  if (description) {
    elements.push({
      tag: "column_set",
      background_style: "grey-50",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          padding: "10px 12px",
          vertical_spacing: "4px",
          elements: [larkNote("问题描述"), larkMarkdown(disarmLarkCardTags(description))],
        },
      ],
    })
  }

  if (isTriage) {
    elements.push(
      larkCallout(
        "**尚未正式入板（Triage）** · 接受入板后才能由默认规则自动调度；也可先取消关闭。",
        "warning",
        LARK_ICON.info
      )
    )
  } else if (runActive) {
    elements.push(
      larkCallout(
        "**执行引擎运行中** · 当前由运行时托管状态，执行完成后将自动流转并解锁操作。",
        "info",
        LARK_ICON.waiting
      )
    )
  } else if (acceptancePending) {
    elements.push(
      larkCallout(
        "**等待验收** · 此 Issue 需有交付被验收后才会完成；也可由你跳过验收直接完成，该操作会被记录。",
        "warning",
        LARK_ICON.info
      )
    )
  }

  // Action buttons (strictly reusing A2UI nodes' exact callback bindings!)
  const actionCols: Record<string, unknown>[] = []
  const runNode = ctx.nodes.get("run")
  if (status === "in_review" && prMeta?.url) {
    actionCols.push({
      tag: "column",
      width: "auto",
      vertical_align: "center",
      elements: [
        larkButton({
          text: prMeta.prNumber ? `查看 PR #${prMeta.prNumber}` : "查看关联 PR",
          type: "primary_filled",
          size: "small",
          icon: LARK_ICON.link,
          behaviors: [{ type: "open_url", default_url: prMeta.url }],
        }),
      ],
    })
  }
  if (runNode) {
    const runBehaviors = await ctx.callback(runNode)
    actionCols.push({
      tag: "column",
      width: "auto",
      vertical_align: "center",
      elements: [
        larkButton({
          text: "立即运行",
          type: actionCols.length === 0 ? "primary_filled" : "default",
          size: "small",
          icon: LARK_ICON.resume,
          behaviors: runBehaviors,
        }),
      ],
    })
  }

  for (const target of moveTargets) {
    const moveNode = ctx.nodes.get(`move_${target}`)
    if (!moveNode) continue
    const moveBehaviors = await ctx.callback(moveNode)
    const isCancel = target === "canceled"
    const isReopen = (status === "done" || status === "canceled") && target === "todo"
    const isAcceptTriage = isTriage && target === "todo"
    const label = isAcceptTriage
      ? "接受并移入待办"
      : isReopen
        ? "重新打开"
        : acceptancePending && target === "done"
          ? "跳过验收并完成"
          : (ISSUE_STATUS_STYLE[target]?.moveVerb ?? `移至 ${target}`)
    actionCols.push({
      tag: "column",
      width: "auto",
      vertical_align: "center",
      elements: [
        larkButton({
          text: label,
          type: isCancel
            ? "danger_text"
            : isAcceptTriage && actionCols.length === 0
              ? "primary_filled"
              : "default",
          size: "small",
          ...(target === "done" || isAcceptTriage
            ? { icon: LARK_ICON.done }
            : isReopen
              ? { icon: LARK_ICON.refresh }
              : {}),
          behaviors: moveBehaviors,
        }),
      ],
    })
  }

  elements.push({ tag: "hr", margin: "2px 0 0 0" })
  if (actionCols.length > 0) {
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: actionCols,
    })
  }

  const safeIdentifier = escapeLarkCardText(disarmLarkCardTags(identifier))
  const footerHint = runActive
    ? `${safeIdentifier} · 正在执行，完成后自动解除状态锁定`
    : status === "done"
      ? `${safeIdentifier} · 已完成`
      : status === "canceled"
        ? `${safeIdentifier} · 已取消`
        : `${safeIdentifier} · 点击按钮可直接在群内流转或运行`

  elements.push({
    tag: "column_set",
    flex_mode: "none",
    horizontal_spacing: "8px",
    margin: "-2px 0 -4px 0",
    columns: [
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        vertical_align: "center",
        elements: [larkNote(footerHint)],
      },
      ...(openHref
        ? [
            {
              tag: "column",
              width: "auto",
              horizontal_align: "right",
              vertical_align: "center",
              elements: [
                larkButton({
                  text: "看板详情",
                  type: "text",
                  size: "tiny",
                  icon: LARK_ICON.link,
                  behaviors: [{ type: "open_url", default_url: larkSidebarUrl(openHref) }],
                }),
              ],
            },
          ]
        : []),
    ],
  })

  const subtitle = [identifier, project ? str(project.name) : "", githubRef ? "联动 GitHub" : ""]
    .filter(Boolean)
    .join(" · ")

  return larkCard({
    widthMode: "fill",
    header: {
      title: disarmLarkCardTags(title),
      subtitle,
      icon: statusStyle.icon,
      tone: statusStyle.tone,
      tags: headerTags.slice(0, 3),
    },
    summary: `${identifier} · ${title}`,
    elements,
  })
}

/** Issue Run Engine Choice Card (`issue_run_choice`). */
async function renderIssueRunChoiceCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const issue = isRecord(dm.issue) ? dm.issue : null
  const options = Array.isArray(dm.options) ? dm.options.filter(isRecord) : []
  if (!issue || options.length === 0) return null

  const identifier = str(issue.identifier) || "ISSUE"
  const title = str(issue.title)
  const cards: Record<string, unknown>[] = []

  for (let idx = 0; idx < options.length; idx++) {
    const opt = options[idx]!
    const optId = str(opt.id)
    const btnNode = ctx.nodes.get(`run_${optId}`)
    if (!btnNode) continue
    const behaviors = await ctx.callback(btnNode)
    const meta = ISSUE_ENGINE_META[optId]
    const label = meta?.title ?? (str(opt.label) || optId)
    const desc = meta?.desc ?? "点击使用此执行引擎启动当前 Issue。"
    const isRec = meta?.recommended === true || idx === 0

    cards.push(
      larkInteractiveContainer({
        hasBorder: true,
        borderColor: isRec ? "blue" : "grey",
        backgroundStyle: isRec ? "blue-50" : "default",
        cornerRadius: "8px",
        padding: "9px 12px",
        behaviors,
        elements: [
          {
            tag: "column_set",
            flex_mode: "none",
            horizontal_spacing: "8px",
            columns: [
              {
                tag: "column",
                width: "weighted",
                weight: 1,
                vertical_align: "center",
                elements: [
                  larkMarkdown(
                    `**${escapeLarkCardText(label)}**${isRec ? " <text_tag color='green'>推荐</text_tag>" : ""}\n<font color='grey'>${escapeLarkCardText(desc)}</font>`,
                    { text_size: "notation" }
                  ),
                ],
              },
              {
                tag: "column",
                width: "auto",
                horizontal_align: "right",
                vertical_align: "center",
                elements: [larkMarkdown(`\`${idx + 1}\``)],
              },
            ],
          },
        ],
      })
    )
  }

  if (cards.length === 0) return null

  return larkCard({
    widthMode: "fill",
    header: {
      title: "选择执行引擎",
      subtitle: `${identifier} · ${disarmLarkCardTags(title)}`,
      icon: LARK_ICON.bot,
      tone: "info",
      tags: [{ text: `${cards.length} 个可用`, tone: "info" }],
    },
    summary: `选择执行引擎 · ${identifier}`,
    elements: [larkNote("多个执行引擎均可处理此 Issue，点击下方任一卡片立即启动："), ...cards],
  })
}

/** Create-Issue Confirmation Card (`issue_create_confirm`). */
async function renderCreateIssueConfirmCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const draft = isRecord(dm.draft) ? dm.draft : null
  const projects = Array.isArray(dm.projects) ? dm.projects.filter(isRecord) : []
  if (!draft || projects.length === 0) return null

  const draftTitle = str(draft.title) || "新 Issue"
  const draftDesc = str(draft.description).trim()
  const defaultProjectId = str(dm.defaultProjectId)

  const projectCards: Record<string, unknown>[] = []
  for (let idx = 0; idx < projects.length; idx++) {
    const project = projects[idx]!
    const projectId = str(project.id)
    const btnNode = ctx.nodes.get(`project_${projectId}`)
    if (!btnNode) continue
    const behaviors = await ctx.callback(btnNode)
    const isDefault = projectId === defaultProjectId
    const key = escapeLarkCardText(str(project.key))
    const name = escapeLarkCardText(disarmLarkCardTags(str(project.name)))
    const desc = str(project.description).trim()
    const descLine = desc
      ? `\n<font color='grey'>${escapeLarkCardText(disarmLarkCardTags(desc))}</font>`
      : ""

    projectCards.push(
      larkInteractiveContainer({
        hasBorder: true,
        borderColor: isDefault ? "blue" : "grey",
        backgroundStyle: isDefault ? "blue-50" : "default",
        cornerRadius: "8px",
        padding: "8px 12px",
        behaviors,
        elements: [
          {
            tag: "column_set",
            flex_mode: "none",
            horizontal_spacing: "8px",
            columns: [
              {
                tag: "column",
                width: "weighted",
                weight: 1,
                vertical_align: "center",
                elements: [
                  larkMarkdown(
                    `<text_tag color='${isDefault ? "blue" : "neutral"}'>${key}</text_tag> **${name}**${isDefault ? " <text_tag color='green'>本会话常用</text_tag>" : ""}${descLine}`,
                    { text_size: "notation" }
                  ),
                ],
              },
              {
                tag: "column",
                width: "auto",
                horizontal_align: "right",
                vertical_align: "center",
                elements: [larkMarkdown(`\`${idx + 1}\``)],
              },
            ],
          },
        ],
      })
    )
  }

  if (projectCards.length === 0) return null

  const cancelNode = ctx.nodes.get("cancel")
  const cancelBehaviors = cancelNode ? await ctx.callback(cancelNode) : undefined

  const elements: Record<string, unknown>[] = [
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
            larkNote("Issue 草稿预览"),
            larkMarkdown(`**${escapeLarkCardText(disarmLarkCardTags(draftTitle))}**`),
            ...(draftDesc
              ? [
                  larkMarkdown(
                    `<font color='grey'>${escapeLarkCardText(disarmLarkCardTags(draftDesc))}</font>`,
                    { text_size: "notation" }
                  ),
                ]
              : []),
          ],
        },
      ],
    },
    larkNote("点击下方项目立即归档创建："),
    ...projectCards,
    { tag: "hr", margin: "2px 0 0 0" },
    {
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "8px",
      margin: "-2px 0 -4px 0",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "center",
          elements: [larkNote("单次确认卡 · 选择后自动收口防重复建单")],
        },
        ...(cancelBehaviors
          ? [
              {
                tag: "column",
                width: "auto",
                horizontal_align: "right",
                vertical_align: "center",
                elements: [
                  larkButton({
                    text: "放弃草稿",
                    type: "danger_text",
                    size: "small",
                    icon: LARK_ICON.close,
                    behaviors: cancelBehaviors,
                  }),
                ],
              },
            ]
          : []),
      ],
    },
  ]

  return larkCard({
    widthMode: "fill",
    header: {
      title: "确认创建 Issue",
      subtitle: "选择归属项目后立即建单，未选择前不会写入",
      icon: LARK_ICON.add,
      tone: "info",
      tags: [{ text: "待确认", tone: "warning" }],
    },
    summary: `确认创建 Issue · ${draftTitle}`,
    elements,
  })
}

/**
 * Dispatch structured A2UI surfaces to their dedicated Card JSON 2.0 renderer.
 * Returns `null` when the surface should use the generic A2UI walker in `card.ts`.
 */
export async function renderStructuredLarkA2UICard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const kind = str(dm.kind) || str(dm.cardKind)

  if (kind === "squad_plan_approval" || ctx.surfaceId.startsWith("plan_approve:")) {
    return renderSquadPlanApprovalCard(ctx)
  }
  if (kind === "agent_plan_approval") {
    return renderAgentPlanApprovalCard(ctx)
  }
  if (kind === "issue_detail") {
    return renderIssueDetailCard(ctx)
  }
  if (kind === "issue_run_choice") {
    return renderIssueRunChoiceCard(ctx)
  }
  if (kind === "issue_create_confirm") {
    return renderCreateIssueConfirmCard(ctx)
  }
  if (kind === "forge_tool_approval" || kind === "tool_approval_context") {
    return renderForgeToolApprovalCard(ctx)
  }
  if (kind === "pr_status") {
    return renderPrStatusCard(ctx)
  }
  if (kind === "stack_delivery_approval") {
    return renderStackDeliveryCard(ctx)
  }
  if (kind === "scheduler_event") {
    return renderSchedulerEventCard(ctx)
  }
  if (kind === "skill_confirm") {
    return renderSkillConfirmCard(ctx)
  }
  if (kind === "room_handoff") {
    return renderRoomHandoffCard(ctx)
  }
  if (
    kind === "workflow_approval" ||
    ctx.surfaceId.startsWith("wfsurf:") ||
    ctx.surfaceId.startsWith("wffanout:")
  ) {
    return renderWorkflowApprovalCard(ctx)
  }
  if (kind === "media_grant" || ctx.surfaceId.startsWith("media_grant:")) {
    return renderMediaGrantCard(ctx)
  }
  if (kind === "help_surface") {
    return renderHelpOnboardingCard(ctx)
  }
  if (ctx.surfaceId.startsWith("notification:")) {
    return renderGenericNotificationCard(ctx)
  }
  return null
}
