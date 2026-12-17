/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { buildLarkA2UICard } from "./card"
import { buildConfirmSurface } from "@/lib/skills/built-in/_shared/confirm-surface"
import { buildRoomHandoffSurface } from "@/lib/connectors/hitl/room-handoff-card"
import { buildApprovalSurface } from "@/lib/ai/agent/execution/hitl/workflow-approval-surface"
import { buildWorkflowHoldSummary } from "@/lib/connectors/hitl/workflow-run-approval"
import { buildMediaGrantSurface } from "@/lib/connectors/hitl/media-grant"
import { buildHelpSurface } from "@/lib/connectors/help/build-help-surface"

function assertCard2Legal(card: Record<string, unknown>): void {
  const body = card.body as { elements?: unknown[] } | undefined
  const walk = (el: unknown, depth: number) => {
    if (!el || typeof el !== "object") return
    if (Array.isArray(el)) {
      el.forEach((c) => walk(c, depth))
      return
    }
    const rec = el as Record<string, unknown>
    if ((rec.tag === "form" || rec.tag === "table") && depth > 0) {
      throw new Error(`Illegal Card 2.0 nesting: ${String(rec.tag)} at depth ${depth}`)
    }
    if (
      rec.tag === "interactive_container" &&
      (!Array.isArray(rec.behaviors) || rec.behaviors.length === 0)
    ) {
      throw new Error("interactive_container missing required behaviors")
    }
    if (Array.isArray(rec.elements)) walk(rec.elements, depth + 1)
    if (Array.isArray(rec.columns)) walk(rec.columns, depth + 1)
  }
  for (const el of body?.elements ?? []) walk(el, 0)
}

describe("hitl-cards (Polish 1: Skill, Room Handoff, Workflow, Media Grant)", () => {
  it("renders skill_confirm as 2x2 parameter tiles without literal ** asterisks", async () => {
    const surface = buildConfirmSurface({
      surfaceId: "skill:cal:1",
      title: "创建飞书日程",
      summary: "将在主日历中创建会议并邀请 4 位参会人。",
      details: [
        { label: "主题", value: "Q3 飞书卡片体验评审" },
        { label: "时间", value: "2026-07-25 14:00 – 15:00" },
        { label: "会议室", value: "3F 灵感会议室" },
      ],
      confirmLabel: "确认创建",
      cancelLabel: "取消",
    })
    const body = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_1",
      surfaceId: "skill:cal:1",
      surface,
    })
    const card = JSON.parse(body.content) as Record<string, unknown>
    assertCard2Legal(card)
    const serialized = JSON.stringify(card)
    expect(serialized).not.toContain("&#42;&#42;")
    expect(serialized).toContain("技能确认")
    expect(serialized).toContain("Q3 飞书卡片体验评审")
    expect(serialized).toContain("确认创建")
  })

  it("renders room_handoff named & multi-choice without bilingual slashes, using interactive_container for pick-one", async () => {
    const namedSurface = buildRoomHandoffSurface({
      bindingId: "ho_1",
      proposerName: "架构师",
      brief: "排查长列表掉帧并提交 PR。",
      choices: [{ id: "sq_perf", name: "性能优化小队" }],
      named: true,
      moreSquads: false,
    })
    const namedCard = JSON.parse(
      (
        await buildLarkA2UICard({
          adapterId: "lark-main",
          conversationKey: "lark:lark-main:oc_1",
          surfaceId: "room_handoff:ho_1",
          surface: namedSurface,
        })
      ).content
    ) as Record<string, unknown>
    assertCard2Legal(namedCard)
    expect(JSON.stringify(namedCard)).toContain("转交小队 · 性能优化小队")
    expect(JSON.stringify(namedCard)).toContain("确认转交并启动")
    expect(JSON.stringify(namedCard)).not.toContain("proposes handing")

    const pickSurface = buildRoomHandoffSurface({
      bindingId: "ho_2",
      proposerName: "值班助理",
      brief: "定位导出 PDF 乱码问题。",
      choices: [
        { id: "sq_fe", name: "前端渲染组" },
        { id: "sq_be", name: "服务端文档组" },
      ],
      named: false,
      moreSquads: true,
    })
    const pickCard = JSON.parse(
      (
        await buildLarkA2UICard({
          adapterId: "lark-main",
          conversationKey: "lark:lark-main:oc_1",
          surfaceId: "room_handoff:ho_2",
          surface: pickSurface,
        })
      ).content
    ) as Record<string, unknown>
    assertCard2Legal(pickCard)
    const els = (pickCard.body as { elements: Array<Record<string, unknown>> }).elements
    expect(els.filter((el) => el.tag === "interactive_container")).toHaveLength(2)
    expect(JSON.stringify(pickCard)).not.toContain("Start 前端渲染组")
  })

  it("renders workflow launch approval cleanly without bilingual English wall of text", async () => {
    const surface = buildApprovalSurface({
      bindingId: "wf_1",
      workflowName: "生产环境回滚工作流",
      summary: buildWorkflowHoldSummary({
        operatorOnly: true,
        requestText: "@Cognia 帮我把 payment-api 回滚到 v2.13.4",
      }),
    })
    const card = JSON.parse(
      (
        await buildLarkA2UICard({
          adapterId: "lark-main",
          conversationKey: "lark:lark-main:oc_1",
          surfaceId: "wfsurf:wf_1",
          surface,
        })
      ).content
    ) as Record<string, unknown>
    assertCard2Legal(card)
    const serialized = JSON.stringify(card)
    expect(serialized).toContain("建议模式")
    expect(serialized).toContain("仅操作员")
    expect(serialized).toContain("触发消息预览")
    expect(serialized).toContain("批准启动工作流")
    expect(serialized).not.toContain("This conversation is in suggest mode")
  })

  it("renders media_grant with privacy scope tiles and single-language actions", async () => {
    const surface = buildMediaGrantSurface({
      bindingId: "mg_1",
      provider: "Anthropic (Claude Sonnet 4)",
    })
    const card = JSON.parse(
      (
        await buildLarkA2UICard({
          adapterId: "lark-main",
          conversationKey: "lark:lark-main:oc_1",
          surfaceId: "media_grant:mg_1",
          surface,
        })
      ).content
    ) as Record<string, unknown>
    assertCard2Legal(card)
    const serialized = JSON.stringify(card)
    expect(serialized).toContain("图片与文件外发授权")
    expect(serialized).toContain("仅发送本地识别文字")
    expect(serialized).toContain("允许 24 小时")
    expect(serialized).toContain("本会话始终允许")
    expect(serialized).not.toContain("Allow for 24h")
  })

  it("renders welcome/help onboarding cards with tinted quick-command deck and skill pills", async () => {
    const surface = buildHelpSurface({
      surfaceId: "help:lark-main:oc_1",
      mode: "help",
      displayName: "Cognia 研发助手",
      quickCommands: [
        { triggerKey: "/status", label: "当前配置", action: { type: "slash", value: "/status" } },
        { triggerKey: "/tasks", label: "定时任务", action: { type: "slash", value: "/tasks" } },
      ],
      skillFamilies: [
        { family: "飞书文档", mutations: ["read", "write"] },
        { family: "Issue 看板", mutations: ["read", "write"] },
      ],
      atStrategy: "mention_activates",
      behaviour: "draft",
    })
    const card = JSON.parse(
      (
        await buildLarkA2UICard({
          adapterId: "lark-main",
          conversationKey: "lark:lark-main:oc_1",
          surfaceId: "help:lark-main:oc_1",
          surface,
        })
      ).content
    ) as Record<string, unknown>
    assertCard2Legal(card)
    const serialized = JSON.stringify(card)
    expect(serialized).toContain("帮助手册")
    expect(serialized).toContain("审批模式")
    expect(serialized).toContain("快捷指令 · 点击直接执行")
    expect(serialized).toContain("<text_tag color='blue'>飞书文档</text_tag>")
    expect(serialized).toContain("orange-50")
  })

  it("handles edge cases: empty skill_confirm (no leading hr, localized Confirm/Cancel), zero-choice handoff, wffanout, and >16 quick commands", async () => {
    const emptySkill = JSON.parse(
      (
        await buildLarkA2UICard({
          adapterId: "lark-main",
          conversationKey: "lark:lark-main:oc_1",
          surfaceId: "skill:empty:1",
          surface: buildConfirmSurface({
            surfaceId: "skill:empty:1",
            title: "快捷操作",
            summary: "",
          }),
        })
      ).content
    ) as { body: { elements: Array<{ tag: string }> } }
    assertCard2Legal(emptySkill)
    expect(emptySkill.body.elements[0]?.tag).not.toBe("hr")
    expect(JSON.stringify(emptySkill)).toContain("确认执行")
    expect(JSON.stringify(emptySkill)).toContain("取消")

    const emptyHandoff = JSON.parse(
      (
        await buildLarkA2UICard({
          adapterId: "lark-main",
          conversationKey: "lark:lark-main:oc_1",
          surfaceId: "room_handoff:empty",
          surface: buildRoomHandoffSurface({
            bindingId: "ho_empty",
            proposerName: "助手",
            brief: "需要小队处理",
            choices: [],
            named: false,
            moreSquads: false,
          }),
        })
      ).content
    ) as Record<string, unknown>
    assertCard2Legal(emptyHandoff)
    expect(JSON.stringify(emptyHandoff)).toContain("尚无可用小队")

    const fanoutCard = JSON.parse(
      (
        await buildLarkA2UICard({
          adapterId: "lark-main",
          conversationKey: "lark:lark-main:oc_1",
          surfaceId: "wffanout:fn_1",
          surface: buildApprovalSurface({
            bindingId: "fn_1",
            workflowName: "客户周报分发",
            summary: "将向 12 个外部群组并行分发周报。",
            meta: { suggestMode: true },
          }),
        })
      ).content
    ) as Record<string, unknown>
    assertCard2Legal(fanoutCard)
    expect(JSON.stringify(fanoutCard)).toContain("扇出审批")
    expect(JSON.stringify(fanoutCard)).toContain("将向 12 个外部群组并行分发周报")

    const manyHelp = JSON.parse(
      (
        await buildLarkA2UICard({
          adapterId: "lark-main",
          conversationKey: "lark:lark-main:oc_1",
          surfaceId: "help:many",
          surface: buildHelpSurface({
            surfaceId: "help:many",
            mode: "help",
            displayName: "Cognia",
            quickCommands: Array.from({ length: 18 }, (_, i) => ({
              triggerKey: `/c${i}`,
              label: `指令 ${i}`,
              action: { type: "slash" as const, value: `/c${i}` },
            })),
            skillFamilies: Array.from({ length: 14 }, (_, i) => ({
              family: `skill.${i}`,
              mutations: ["read" as const],
            })),
          }),
        })
      ).content
    ) as Record<string, unknown>
    assertCard2Legal(manyHelp)
    expect(JSON.stringify(manyHelp)).toContain("另有 2 项快捷指令")
    expect(JSON.stringify(manyHelp)).toContain("+2")
  })
})
