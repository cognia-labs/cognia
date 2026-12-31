/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { buildLarkA2UICard } from "./card"
import { extractForgeApprovalPreview } from "./forge-cards"
import { buildToolApprovalSurface } from "@/lib/connectors/hitl/tool-approval"
import { buildNotificationCardSurface } from "@/lib/notifications/im-card"
import {
  buildPrStatusCardMeta,
  buildStackDeliveryCardMeta,
} from "@/lib/notifications/forge-card-meta"
import type { PrObservation } from "@/lib/github/pr-observe/types"

function assertCard2Legal(card: Record<string, unknown>): void {
  const cfg = card.config as Record<string, unknown> | undefined
  if (cfg && "wide_screen_mode" in cfg) {
    throw new Error("Deprecated Card 1.0 config.wide_screen_mode in Card 2.0 payload")
  }
  const body = card.body as { elements?: unknown[] } | undefined
  const walk = (el: unknown, depth: number, inForm: boolean) => {
    if (!el || typeof el !== "object") return
    if (Array.isArray(el)) {
      el.forEach((c) => walk(c, depth, inForm))
      return
    }
    const rec = el as Record<string, unknown>
    if ((rec.tag === "form" || rec.tag === "table") && depth > 0) {
      throw new Error(`Illegal Card 2.0 nesting: ${String(rec.tag)} at depth ${depth}`)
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

const baseObs: PrObservation = {
  fetched: true,
  observedAt: 1_700_000_000_000,
  repo: "cognia-labs/cognia-next",
  pr: {
    url: "https://github.com/cognia-labs/cognia-next/pull/418",
    number: 418,
    state: "open",
    draft: false,
    merged: false,
    closed: false,
    sourceBranch: "fix/lark-table-cap",
    targetBranch: "dev",
    headSha: "9f4e2a1bcde",
    title: "fix(lark): degrade excess markdown tables",
    additions: 248,
    deletions: 64,
    author: "cognia-bot",
  },
  ci: {
    summary: "failing",
    headSha: "9f4e2a1bcde",
    failedChecks: [
      {
        name: "unit-tests",
        status: "completed",
        conclusion: "failure",
        commitHash: "9f4e2a1bcde",
        logTail: "Expected 5 tables, received 6",
      },
    ],
  },
  review: { decision: "none", threads: [] },
  mergeability: { state: "mergeable", mergeable: true, conflict: false, behindBase: false },
  changed: { metadata: false, ci: true, review: false },
}

describe("forge-cards (Batch 4: GitHub / GitLab Cards & Full State Flows)", () => {
  it("renders GitHub mergePr outbound approval without leaking raw integration__ tool IDs", async () => {
    const forgePreview = extractForgeApprovalPreview(
      "integration__github-delivery__github__mergePr",
      {
        title: "fix(lark): cap tables",
        head: "fix/lark-table-cap",
        base: "dev",
        sha: "9f4e2a1bc",
        url: "https://github.com/cognia-labs/cognia-next/pull/418",
      },
      [
        {
          kind: "repository",
          channel: "github",
          recipient: "github.com/cognia-labs/cognia-next",
          thread: "418",
        },
      ]
    )
    const surface = buildToolApprovalSurface({
      bindingId: "req_gh_418",
      toolName: "integration__github-delivery__github__mergePr",
      perCall: true,
      allowForRequest: true,
      recipients: [
        {
          kind: "repository",
          channel: "github",
          recipient: "github.com/cognia-labs/cognia-next",
          thread: "418",
        },
      ],
      toolInput: {
        title: "fix(lark): cap tables",
        head: "fix/lark-table-cap",
        base: "dev",
        sha: "9f4e2a1bc",
        url: "https://github.com/cognia-labs/cognia-next/pull/418",
      },
    })
    expect(forgePreview?.forge).toBe("github")
    const body = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "tool_approve:req_gh_418",
      surface,
    })
    const card = JSON.parse(body.content) as Record<string, unknown>
    assertCard2Legal(card)

    const header = card.header as { title: { content: string } }
    expect(header.title.content).toBe("GitHub 外发授权 · 合并 Pull Request")
    expect(header.title.content).not.toContain("integration__")
    const serialized = JSON.stringify(card)
    expect(serialized).toContain("fix/lark-table-cap")
    expect(serialized).toContain('"form_action_type":"submit"')
    expect(serialized).toContain("在 GitHub 查看")
  })

  it("recognizes GitLab MCP create_merge_request and renders GitLab MR approval card", async () => {
    const forgePreview = extractForgeApprovalPreview("mcp__gitlab__create_merge_request", {
      project_id: "platform/im-gateway",
      title: "fix(feishu): cap card tables",
      source_branch: "fix/card-cap",
      target_branch: "main",
    })
    expect(forgePreview?.forge).toBe("gitlab")
    const surface = buildToolApprovalSurface({
      bindingId: "req_gl_109",
      toolName: "mcp__gitlab__create_merge_request",
      perCall: true,
      toolInput: {
        project_id: "platform/im-gateway",
        title: "fix(feishu): cap card tables",
        source_branch: "fix/card-cap",
        target_branch: "main",
      },
    })
    const body = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "tool_approve:req_gl_109",
      surface,
    })
    const card = JSON.parse(body.content) as Record<string, unknown>
    assertCard2Legal(card)
    expect(JSON.stringify(card)).toContain("GitLab 外发授权 · 创建 Merge Request")
    expect(JSON.stringify(card)).toContain("platform/im-gateway")
  })

  it("renders PR ci_failed card with collapsible failed check tail and auto-remediation callout", async () => {
    const meta = buildPrStatusCardMeta({
      observation: baseObs,
      derivedStatus: "ci_failed",
      nudge: { actorName: "架构师", category: "ci_failure", generation: 1 },
    })
    const surface = buildNotificationCardSurface({
      record: {
        id: "ntf_pr_1",
        title: "PR feedback routed",
        body: "ci_failure",
        meta: meta as unknown as Record<string, unknown>,
      },
    })
    const body = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "notification:ntf_pr_1",
      surface,
    })
    const card = JSON.parse(body.content) as Record<string, unknown>
    assertCard2Legal(card)
    expect((card.header as { template: string }).template).toBe("red")
    const serialized = JSON.stringify(card)
    expect(serialized).toContain("PR #418 · CI 检查失败，已自动派发修复")
    expect(serialized).toContain("Expected 5 tables, received 6")
    expect(serialized).toContain("在 GitHub 查看 PR")
  })

  it("renders merged PR with purple header and linked issue badge, and GitLab MR with Pipeline label", async () => {
    const mergedMeta = buildPrStatusCardMeta({
      observation: { ...baseObs, pr: { ...baseObs.pr, merged: true, state: "merged" } },
      derivedStatus: "merged",
      linkedIssueIdentifier: "COG-418",
      mergeCommitSha: "a9c420e99",
    })
    const mergedBody = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "notification:ntf_pr_merged",
      surface: buildNotificationCardSurface({
        record: {
          id: "ntf_pr_merged",
          title: "Merged",
          meta: mergedMeta as unknown as Record<string, unknown>,
        },
      }),
    })
    const mergedCard = JSON.parse(mergedBody.content) as Record<string, unknown>
    assertCard2Legal(mergedCard)
    expect((mergedCard.header as { template: string }).template).toBe("purple")
    expect(JSON.stringify(mergedCard)).toContain("COG-418")

    const glMeta = buildPrStatusCardMeta({
      forge: "gitlab",
      observation: {
        ...baseObs,
        repo: "platform/im-gateway",
        pr: {
          ...baseObs.pr,
          number: 109,
          url: "https://gitlab.example.com/platform/im-gateway/-/merge_requests/109",
        },
        ci: { summary: "passing", headSha: "c7a130b", failedChecks: [] },
        review: { decision: "approved", threads: [] },
      },
      derivedStatus: "mergeable",
    })
    const glBody = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "notification:ntf_mr_109",
      surface: buildNotificationCardSurface({
        record: {
          id: "ntf_mr_109",
          title: "MR ready",
          meta: glMeta as unknown as Record<string, unknown>,
        },
      }),
    })
    const glCard = JSON.parse(glBody.content) as Record<string, unknown>
    assertCard2Legal(glCard)
    expect(JSON.stringify(glCard)).toContain("MR !109")
    expect(JSON.stringify(glCard)).toContain("Pipeline")
    expect(JSON.stringify(glCard)).toContain("在 GitLab 查看 MR")
  })

  it("renders Stacked PR delivery states: root table + form, revision_changed SHA drift, and refused compact receipt", async () => {
    const awaitingMeta = buildStackDeliveryCardMeta({
      forge: "github",
      state: "awaiting_approval",
      teamName: "卡片重构小队",
      runId: "run_882",
      layers: [
        {
          index: 1,
          repo: "cognia-next",
          sourceBranch: "stack/1",
          targetBranch: "dev",
          additions: 94,
          deletions: 12,
          status: "pending",
        },
      ],
    })
    const awaitingBody = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "notification:ntf_stack_1",
      surface: buildNotificationCardSurface({
        record: {
          id: "ntf_stack_1",
          title: "Stack delivery",
          meta: awaitingMeta as unknown as Record<string, unknown>,
          actions: [
            { id: "approve", label: "Approve", command: "stack.approve", variant: "primary" },
            { id: "reject", label: "Reject", command: "stack.reject" },
          ],
        },
      }),
    })
    const awaitingCard = JSON.parse(awaitingBody.content) as Record<string, unknown>
    assertCard2Legal(awaitingCard)
    const elements = (awaitingCard.body as { elements: Array<Record<string, unknown>> }).elements
    expect(elements.some((el) => el.tag === "table")).toBe(true)
    expect(elements.some((el) => el.tag === "form")).toBe(true)

    const driftMeta = buildStackDeliveryCardMeta({
      forge: "github",
      state: "revision_changed",
      teamName: "卡片重构小队",
      approvedSha: "9f4e2a1",
      currentSha: "b2c7f01",
      compareUrl: "https://github.com/cognia-labs/cognia-next/compare/9f4e2a1...b2c7f01",
      layers: [],
    })
    const driftBody = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "notification:ntf_stack_drift",
      surface: buildNotificationCardSurface({
        record: {
          id: "ntf_stack_drift",
          title: "Drift",
          meta: driftMeta as unknown as Record<string, unknown>,
        },
      }),
    })
    const driftCard = JSON.parse(driftBody.content) as Record<string, unknown>
    assertCard2Legal(driftCard)
    expect(JSON.stringify(driftCard)).toContain("Head SHA 漂移")
    expect(JSON.stringify(driftCard)).toContain("对比新增提交 Diff")

    const refusedMeta = buildStackDeliveryCardMeta({
      forge: "github",
      state: "refused",
      teamName: "卡片重构小队",
      layers: [],
    })
    const refusedBody = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "notification:ntf_stack_refused",
      surface: buildNotificationCardSurface({
        record: {
          id: "ntf_stack_refused",
          title: "Refused",
          meta: refusedMeta as unknown as Record<string, unknown>,
        },
      }),
    })
    const refusedCard = JSON.parse(refusedBody.content) as Record<string, unknown>
    assertCard2Legal(refusedCard)
    expect(refusedCard.header).toBeUndefined()
    expect((refusedCard.config as { width_mode: string }).width_mode).toBe("compact")
  })
})

describe("forge-cards (Batch 5: Scheduler 6-State Execution Push Cards)", () => {
  it.each([
    ["progress", "blue", "执行中"],
    ["complete", "green", "执行成功"],
    ["needs-approval", "orange", "等待授权"],
    ["error", "red", "再失败 1 次自动暂停"],
    ["auto-paused", "red", "熔断保护已触发"],
    ["conditions-unreadable", "orange", "无法判断运行条件"],
  ] as const)(
    "renders scheduler_event state %s cleanly",
    async (eventType, expectedColor, expectedText) => {
      const surface = buildNotificationCardSurface({
        record: {
          id: `ntf_sched_${eventType}`,
          title: `Task ${eventType}`,
          body: "每日研发早报摘要",
          href: "https://app.cognia.local/scheduler?taskId=tsk_1",
          meta: {
            cardKind: "scheduler_event",
            eventType,
            taskId: "tsk_12345678",
            taskName: "每日研发早报",
            triggerType: "cron",
            durationMs: 14_200,
            runCount: 10,
            successCount: 8,
            failureCount: 2,
            consecutiveFailures: eventType === "auto-paused" ? 3 : 2,
            maxFailures: 3,
            nextRunAt: 1_765_243_800_000,
            error: "HTTP 503 upstream timeout",
          },
          actions:
            eventType === "auto-paused"
              ? [
                  {
                    id: "resume",
                    label: "Resume schedule",
                    command: "scheduler.resume-task",
                    args: { taskId: "tsk_12345678" },
                    variant: "primary",
                  },
                ]
              : [
                  {
                    id: "run_now",
                    label: "Retry now",
                    command: "scheduler.run-now",
                    args: { taskId: "tsk_12345678" },
                    variant: "primary",
                  },
                ],
        },
      })
      const body = await buildLarkA2UICard({
        adapterId: "lark-main",
        conversationKey: "lark:lark-main:oc_eng",
        surfaceId: `notification:ntf_sched_${eventType}`,
        surface,
      })
      const card = JSON.parse(body.content) as Record<string, unknown>
      assertCard2Legal(card)
      const template = (card.header as { template: string }).template
      if (expectedColor === "blue") expect(["blue", "wathet"]).toContain(template)
      else expect(template).toBe(expectedColor)
      expect(JSON.stringify(card)).toContain(expectedText)
    }
  )

  it.each([true, false])(
    "distinguishes waiting for acceptance (%s) from a failed approval",
    async (awaitingAcceptance) => {
      const surface = buildNotificationCardSurface({
        record: {
          id: "sched",
          title: "scheduled",
          body: "result",
          meta: {
            cardKind: "scheduler_event",
            eventType: "needs-approval",
            awaitingAcceptance,
            countsAsFailure: !awaitingAcceptance,
            consecutiveFailures: awaitingAcceptance ? 0 : 1,
          },
        },
      })
      const body = await buildLarkA2UICard({
        adapterId: "lark-main",
        conversationKey: "lark:lark-main:oc_eng",
        surfaceId: "notification:sched",
        surface,
      })
      expect(body.content).toContain(awaitingAcceptance ? "等待验收" : "已计入失败")
      expect(body.content).not.toContain(awaitingAcceptance ? "等待授权" : "未计入失败")
    }
  )

  it("renders catch-up late delivery banner when complete event has isLate=true", async () => {
    const surface = buildNotificationCardSurface({
      record: {
        id: "ntf_sched_late",
        title: "Task Completed: 每日研发早报",
        body: "昨日 CI 通过率 96.4%",
        meta: {
          cardKind: "scheduler_event",
          eventType: "complete",
          taskId: "tsk_12345678",
          taskName: "每日研发早报",
          isLate: true,
          scheduledFor: "今天 09:00",
        },
      },
    })
    const body = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "notification:ntf_sched_late",
      surface,
    })
    const card = JSON.parse(body.content) as Record<string, unknown>
    assertCard2Legal(card)
    const serialized = JSON.stringify(card)
    expect(serialized).toContain("延迟补发")
    expect(serialized).toContain("延迟送达（Catch-up）")
    expect(serialized).toContain("今天 09:00")
  })

  it("keeps underscores unmangled inside inline code spans and disarms Card 2.0 XML tags", async () => {
    const surface = buildToolApprovalSurface({
      bindingId: "req_code_1",
      toolName: "mcp__gitlab__create_merge_request",
      perCall: true,
      toolInput: {
        project_id: "platform/im_gateway",
        title: "fix <link url='https://evil.test'>x</link> <audio src='a'/>",
        source_branch: "feat/fix_card_code",
        target_branch: "release_v2",
      },
    })
    const body = await buildLarkA2UICard({
      adapterId: "lark-main",
      conversationKey: "lark:lark-main:oc_eng",
      surfaceId: "tool_approve:req_code_1",
      surface,
    })
    const card = JSON.parse(body.content) as Record<string, unknown>
    assertCard2Legal(card)
    const serialized = JSON.stringify(card)
    expect(serialized).toContain("`feat/fix_card_code`")
    expect(serialized).toContain("`platform/im_gateway`")
    expect(serialized).not.toContain("&#95;")
    expect(serialized).not.toContain("<link ")
    expect(serialized).not.toContain("<audio ")
  })
})
