/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { buildLarkA2UICard } from "./card"
import { buildPlanApprovalSurface } from "@/lib/connectors/hitl/plan-approval"
import { buildNotificationCardSurface } from "@/lib/notifications/im-card"
import {
  buildCreateIssueConfirmSurface,
  buildIssueCardSurface,
  buildIssueRunChoiceSurface,
} from "@/lib/issues/im/card"

function assertNoNestedRootOnlyTags(card: Record<string, unknown>): void {
  const cfg = card.config as Record<string, unknown> | undefined
  if (cfg && "wide_screen_mode" in cfg) {
    throw new Error("Deprecated Card 1.0 config.wide_screen_mode in Card 2.0 payload")
  }
  const body = card.body as { elements?: unknown[] } | undefined
  const walk = (el: unknown, depth: number, inForm: boolean) => {
    if (!el || typeof el !== "object") return
    if (Array.isArray(el)) {
      el.forEach((child) => walk(child, depth, inForm))
      return
    }
    const rec = el as Record<string, unknown>
    if ((rec.tag === "form" || rec.tag === "table") && depth > 0) {
      throw new Error(`Illegal Card JSON 2.0 nesting: ${String(rec.tag)} at depth ${depth}`)
    }
    if (rec.tag === "table") {
      const hs = rec.header_style as { text_size?: string } | undefined
      if (hs?.text_size && hs.text_size !== "normal" && hs.text_size !== "heading") {
        throw new Error(`Illegal table.header_style.text_size: ${hs.text_size}`)
      }
    }
    if (inForm && rec.tag === "button" && (typeof rec.name !== "string" || !rec.name.trim())) {
      throw new Error("Missing required Card JSON 2.0 button.name inside form")
    }
    const nextInForm = inForm || rec.tag === "form"
    if (Array.isArray(rec.elements)) walk(rec.elements, depth + 1, nextInForm)
    if (Array.isArray(rec.columns)) walk(rec.columns, depth + 1, nextInForm)
  }
  for (const el of body?.elements ?? []) walk(el, 0, false)
}

describe("structured-cards (Batch 2: Squad & Single-Agent Plan Approvals)", () => {
  it("renders Squad plan_approve as a legal Card 2.0 root form carrying feedback + approve/reject bindings", async () => {
    const surface = buildPlanApprovalSurface({
      bindingId: "pln_901",
      objective: "重构飞书卡片交互",
      planText:
        "1. 统一结果卡分页对齐\n2. 改造审批卡为根级合法 Form\n3. 补充完整单测与回归测试\n" +
        "补充说明 ".repeat(120),
      riskReason: "修改线上发布网关 <at id=all></at>",
      operatorOnly: true,
      revision: 2,
    })

    const body = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_squad",
      surfaceId: "plan_approve:lark:lark-main:oc_squad:pln_901",
      surface,
    })
    expect(body.msg_type).toBe("interactive")
    const card = JSON.parse(body.content) as Record<string, unknown>
    assertNoNestedRootOnlyTags(card)

    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements
    const form = elements.find((el) => el.tag === "form") as {
      name: string
      elements: Array<Record<string, unknown>>
    }
    expect(form).toBeDefined()
    expect(form.name).toBe("squad_plan_approval_form")
    expect(form.elements.some((el) => el.tag === "input" && el.name === "feedback")).toBe(true)

    const serialized = JSON.stringify(card)
    expect(serialized).toContain("plna:pln_901")
    expect(serialized).toContain("plnr:pln_901")
    expect(serialized).toContain('"form_action_type":"submit"')
    expect(serialized).toContain("第 2 版")
    expect(serialized).toContain("风险门禁")
    expect(serialized).toContain("仅操作员")
    expect(serialized).not.toContain("<at id=all>")
    expect(elements.some((el) => el.tag === "collapsible_panel")).toBe(true)
  })

  it("renders Single-Agent AgentPlan approval notification with steps, resumeMode select, feedback input, and 3-way actions", async () => {
    const surface = buildNotificationCardSurface({
      record: {
        id: "ntf_plan_7",
        title: "Plan awaiting approval: 升级通知中心卡片",
        body: "3 step(s) · exit plan mode",
        href: "https://app.cognia.local/?session=sess_1",
        level: "warning",
        source: "session",
        sourceRef: { kind: "plan", id: "plan_7" },
        meta: {
          cardKind: "agent_plan_approval",
          planId: "plan_7",
          title: "升级通知中心卡片",
          description: "为飞书单 Agent 计划模式提供与桌面端一致的审批体验。",
          source: "exit_plan_mode",
          executionMode: "in_session",
          totalSteps: 3,
          steps: [
            { id: "s1", title: "梳理计划字段与回调命令", kind: "agent_turn" },
            { id: "s2", title: "确认 Diff 审查改动", kind: "editor_review" },
            { id: "s3", title: "运行全量回归工作流", kind: "sub_workflow" },
          ],
          planText: "# 计划文档\n\n详细步骤说明 <at id=all></at>",
          planTruncated: false,
        },
        actions: [
          {
            id: "approve",
            label: "Approve",
            command: "plan.approval.respond",
            args: { planId: "plan_7", decision: "approve" },
            variant: "primary",
          },
          {
            id: "keep_planning",
            label: "Keep planning",
            command: "plan.approval.respond",
            args: { planId: "plan_7", decision: "keep_planning" },
            variant: "secondary",
          },
          {
            id: "reject",
            label: "Reject",
            command: "plan.approval.respond",
            args: { planId: "plan_7", decision: "reject" },
            variant: "secondary",
          },
        ],
      },
    })

    const body = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_chat",
      surfaceId: "notification:ntf_plan_7",
      surface,
    })
    expect(body.msg_type).toBe("interactive")
    const card = JSON.parse(body.content) as Record<string, unknown>
    assertNoNestedRootOnlyTags(card)

    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements
    const form = elements.find((el) => el.tag === "form") as {
      name: string
      elements: Array<Record<string, unknown>>
    }
    expect(form).toBeDefined()
    expect(form.name).toBe("agent_plan_approval_form")
    expect(form.elements.some((el) => el.tag === "select_static" && el.name === "resumeMode")).toBe(
      true
    )
    expect(form.elements.some((el) => el.tag === "input" && el.name === "feedback")).toBe(true)

    const serialized = JSON.stringify(card)
    expect(serialized).toContain("执行计划待确认 · 升级通知中心卡片")
    expect(serialized).toContain('"form_action_type":"submit"')
    expect(serialized).toContain("Diff 审查")
    expect(serialized).toContain("工作流")
    expect(serialized).toContain("继续完善")
    expect(serialized).toContain("确认拒绝此执行计划？")
    expect(serialized).not.toContain("<at id=all>")
  })
})

describe("structured-cards (Batch 3: Issue 3 Surfaces + 7-state Lifecycle + GitHub PR/CI)", () => {
  it("renders Issue detail in_review with GitHub issue + PR/CI badges, 2x2 tiles, and primary PR button", async () => {
    const surface = buildIssueCardSurface({
      surfaceId: "issue:iss_418",
      issue: {
        id: "iss_418",
        identifier: "COG-418",
        title: "修复超长表格被截断",
        description: "保留前 5 个表格并对超额部分平滑降级。",
        status: "in_review",
        priority: "high",
        assignee: { kind: "agent", id: "char_1", label: "架构师" },
        githubRef: {
          repoFullName: "cognia-labs/cognia-next",
          number: 412,
          htmlUrl: "https://github.com/cognia-labs/cognia-next/issues/412",
        },
        externalRefs: [
          {
            provider: "github-pr",
            externalId: "cognia-labs/cognia-next#418",
            url: "https://github.com/cognia-labs/cognia-next/pull/418",
            meta: { prState: "open", ciState: "passing" },
          },
        ],
      },
      project: { key: "COG", name: "Cognia Core" },
      moveTargets: ["done", "todo"],
      canRun: false,
      openHref: "https://app.cognia.local/issues?id=iss_418",
    })
    const body = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "issue:iss_418",
      surface,
    })
    const card = JSON.parse(body.content) as Record<string, unknown>
    assertNoNestedRootOnlyTags(card)

    const serialized = JSON.stringify(card)
    expect(serialized).toContain("待审核")
    expect(serialized).toContain("PR #418")
    expect(serialized).toContain("CI 通过")
    expect(serialized).toContain("cognia-next#412")
    expect(serialized).toContain("查看 PR #418")
    expect(serialized).toContain("标记完成")
  })

  it("says an Issue waits for acceptance and labels the button that skips it (D20)", async () => {
    const surface = buildIssueCardSurface({
      surfaceId: "issue:iss_held",
      issue: {
        id: "iss_held",
        identifier: "COG-7",
        title: "等待验收",
        status: "in_review",
        priority: "none",
        completionHold: { rootRunId: "root", profile: "merged", since: 1 },
      },
      moveTargets: ["done", "todo"],
      canRun: false,
      openHref: "https://app.cognia.local/issues?id=iss_held",
    })
    const body = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "issue:iss_held",
      surface,
    })
    expect(body.content).toContain("等待验收")
    expect(body.content).toContain("跳过验收并完成")
    expect(body.content).not.toContain("标记完成")
  })

  it("renders Issue triage state with warning callout and accept action", async () => {
    const surface = buildIssueCardSurface({
      surfaceId: "issue:iss_triage",
      issue: {
        id: "iss_triage",
        identifier: "COG-501",
        title: "待分诊提议",
        status: "todo",
        priority: "medium",
        triage: "pending",
      },
      moveTargets: ["todo", "canceled"],
      canRun: false,
      openHref: "https://app.cognia.local/issues?id=iss_triage",
    })
    const body = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "issue:iss_triage",
      surface,
    })
    const card = JSON.parse(body.content) as Record<string, unknown>
    assertNoNestedRootOnlyTags(card)
    const serialized = JSON.stringify(card)
    expect(serialized).toContain("待分诊")
    expect(serialized).toContain("接受并移入待办")
    expect(serialized).toContain("取消 Issue")
  })

  it("renders Issue run engine choice as clickable interactive_container cards", async () => {
    const surface = buildIssueRunChoiceSurface({
      surfaceId: "issue-run-choice:iss_418",
      issue: { id: "iss_418", identifier: "COG-418", title: "修复超长表格" },
      options: [
        { id: "agent-task", label: "Single agent" },
        { id: "agent-team", label: "Agent team" },
        { id: "github-loop", label: "GitHub loop" },
      ],
    })
    const body = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "issue-run-choice:iss_418",
      surface,
    })
    const card = JSON.parse(body.content) as Record<string, unknown>
    assertNoNestedRootOnlyTags(card)
    const elements = (card.body as { elements: Array<Record<string, unknown>> }).elements
    const containers = elements.filter((el) => el.tag === "interactive_container")
    expect(containers).toHaveLength(3)
    const serialized = JSON.stringify(card)
    expect(serialized).toContain("单智能体 · Single Agent")
    expect(serialized).toContain("多智能体小队 · Agent Team")
    expect(serialized).toContain("GitHub 自动循环 · GitHub Loop")
  })

  it("renders Create-Issue confirmation without escaped ** asterisks and with interactive project cards", async () => {
    const surface = buildCreateIssueConfirmSurface({
      surfaceId: "issue-create:draft_1",
      draft: {
        draftId: "draft_1",
        title: "支持深色模式 DAG 适配",
        description: "依据用户外观偏好生成深色拓扑图。",
      },
      projects: [
        { id: "p_core", key: "COG", name: "Cognia Core" },
        { id: "p_im", key: "IM", name: "IM Connectors" },
      ],
      defaultProjectId: "p_im",
    })
    const body = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "issue-create:draft_1",
      surface,
    })
    const card = JSON.parse(body.content) as Record<string, unknown>
    assertNoNestedRootOnlyTags(card)
    const serialized = JSON.stringify(card)
    expect(serialized).not.toContain("&#42;&#42;")
    expect(serialized).toContain("IM Connectors")
    expect(serialized).toContain("本会话常用")
    expect(serialized).toContain("放弃草稿")
  })
})
