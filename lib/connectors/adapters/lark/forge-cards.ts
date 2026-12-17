/**
 * Feishu Card JSON 2.0 renderers for GitHub / GitLab forge interactions and
 * structured Notification Center cards:
 *   1. `renderForgeToolApprovalCard` — GitHub & GitLab outbound write approvals
 *   2. `renderPrStatusCard`          — Provider-neutral 9-state PR / MR telemetry
 *   3. `renderStackDeliveryCard`     — 6-state Stacked PR / multi-repo delivery + SHA drift
 *   4. `renderGenericNotificationCard` — Clean semantic Notification Center cards
 *
 * Strictly Card JSON 2.0 compliant (`form` and `table` at root `body.elements` only).
 */

import {
  LARK_ICON,
  disarmLarkCardTags,
  escapeLarkCardText,
  larkButton,
  larkCallout,
  larkCard,
  larkCollapsiblePanel,
  larkInlineCode,
  larkLocalDateTimePair,
  larkMarkdown,
  larkNote,
  larkSidebarUrl,
  resolveLarkWebUrl,
  type LarkCardTone,
  type LarkHeaderTag,
  type LarkIcon,
} from "./card-kit"
import type { StructuredLarkCardContext } from "./structured-cards"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function safeHttpUrl(url: string | undefined): string | undefined {
  return resolveLarkWebUrl(url)
}

function clampButtonText(text: string, fallback: string): string {
  const cleaned = text.replace(/[\r\n]+/g, " ").trim()
  if (!cleaned) return fallback
  return cleaned.length > 80 ? `${cleaned.slice(0, 79)}…` : cleaned
}

function tileRow(items: ReadonlyArray<{ label: string; value: string }>): Record<string, unknown> {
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

function compactReceiptCard(opts: {
  icon: LarkIcon
  color: "green" | "grey" | "orange" | "red" | "blue"
  text: string
  summary?: string
  linkText?: string
  linkUrl?: string
}): Record<string, unknown> {
  const columns: Record<string, unknown>[] = [
    {
      tag: "column",
      width: "weighted",
      weight: 1,
      vertical_align: "center",
      elements: [
        {
          tag: "markdown",
          icon: { tag: "standard_icon", token: opts.icon, color: opts.color },
          content: opts.text,
          text_size: "notation",
        },
      ],
    },
  ]
  if (opts.linkText && opts.linkUrl) {
    columns.push({
      tag: "column",
      width: "auto",
      horizontal_align: "right",
      vertical_align: "center",
      elements: [
        larkButton({
          text: opts.linkText,
          type: "text",
          size: "tiny",
          icon: LARK_ICON.link,
          behaviors: [{ type: "open_url", default_url: opts.linkUrl }],
        }),
      ],
    })
  }
  return {
    schema: "2.0",
    config: {
      update_multi: true,
      width_mode: "compact",
      ...(opts.summary ? { summary: { content: opts.summary } } : {}),
    },
    body: {
      padding: "10px 14px",
      elements: [{ tag: "column_set", flex_mode: "none", horizontal_spacing: "8px", columns }],
    },
  }
}

export interface ToolApprovalForgePreview {
  forge: "github" | "gitlab"
  operationLabel: string
  repo?: string
  thread?: string
  title?: string
  sourceBranch?: string
  targetBranch?: string
  headSha?: string
  additions?: number
  deletions?: number
  body?: string
  command?: string
  url?: string
}

const FORGE_OPERATION_LABELS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /(?:^|__|[_.-])(mergePr|merge_pull_request|merge_merge_request|pr\s+merge|mr\s+merge)/i,
    "合并 Pull/Merge Request",
  ],
  [
    /(?:^|__|[_.-])(openPr|createPr|create_pull_request|create_merge_request|pr\s+create|mr\s+create)/i,
    "创建 Pull/Merge Request",
  ],
  [
    /(?:^|__|[_.-])(commentPr|create_issue_comment|create_merge_request_note|comment|review|pr\s+comment|pr\s+review|mr\s+note)/i,
    "发表代码评审/评论",
  ],
  [/(?:^|__|[_.-])(publishStack|push_files|push|git\s+push)/i, "推送代码分支"],
  [/(?:^|__|[_.-])(create_issue|openIssue|issue\s+create)/i, "创建远端 Issue"],
  [/(?:^|__|[_.-])(close|update|edit)/i, "更新远端状态"],
]

function strField(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const v = obj[key]
    if (typeof v === "string" && v.trim()) return v.trim()
    if (typeof v === "number" && Number.isFinite(v)) return String(v)
  }
  return undefined
}

/**
 * Extract structured GitHub / GitLab preview fields from a vendor-neutral
 * tool approval request (runs inside the Lark card adapter so `hitl/tool-approval.ts`
 * stays vendor-neutral per ADR-0250 §14 G8).
 */
export function extractForgeApprovalPreview(
  toolName: string,
  input: unknown,
  recipients?: ReadonlyArray<Record<string, unknown>>
): ToolApprovalForgePreview | undefined {
  const rec = isRecord(input) ? input : {}
  const repoTarget = recipients?.find((t) => t.kind === "repository")
  const cmd = strField(rec, ["command", "cmd"])
  const lowerTool = toolName.toLowerCase()
  const isGitlab =
    repoTarget?.channel === "gitlab" ||
    /gitlab/.test(lowerTool) ||
    Boolean(cmd && /\bglab\s+(mr|issue|release)\b/i.test(cmd))
  const isGithub =
    repoTarget?.channel === "github" ||
    /github/.test(lowerTool) ||
    Boolean(cmd && /\bgh\s+(pr|issue|release|api)\b/i.test(cmd))
  if (!isGitlab && !isGithub && !repoTarget) return undefined

  const forge: "github" | "gitlab" = isGitlab ? "gitlab" : "github"
  const probe = `${toolName} ${cmd ?? ""}`
  let operationLabel = forge === "gitlab" ? "GitLab 外发写入" : "GitHub 外发写入"
  for (const [pattern, label] of FORGE_OPERATION_LABELS) {
    if (pattern.test(probe)) {
      operationLabel = label.replace(
        "Pull/Merge Request",
        forge === "gitlab" ? "Merge Request" : "Pull Request"
      )
      break
    }
  }

  const rawTargetRecipient = typeof repoTarget?.recipient === "string" ? repoTarget.recipient : ""
  const repoFromTarget = rawTargetRecipient
    .replace(/^https?:\/\//i, "")
    .replace(/^(?:github\.com|gitlab\.com)\//i, "")
  const owner = strField(rec, ["owner", "namespace"])
  const name = strField(rec, ["repo", "repository", "project_id", "project"])
  const repo = repoFromTarget || (owner && name ? `${owner}/${name}` : name)
  const thread =
    (typeof repoTarget?.thread === "string" ? repoTarget.thread : undefined) ||
    strField(rec, [
      "pull_number",
      "pullNumber",
      "prNumber",
      "merge_request_iid",
      "iid",
      "issue_number",
      "issueNumber",
      "number",
    ])
  const title = strField(rec, ["title", "subject"])
  const sourceBranch = strField(rec, ["head", "source_branch", "sourceBranch", "branch"])
  const targetBranch = strField(rec, ["base", "target_branch", "targetBranch"])
  const headSha = strField(rec, ["sha", "headSha", "head_sha"])
  const body = strField(rec, ["body", "comment", "note", "description", "message"])
  const url = strField(rec, ["url", "htmlUrl", "html_url", "web_url"])

  return {
    forge,
    operationLabel,
    ...(repo ? { repo } : {}),
    ...(thread ? { thread } : {}),
    ...(title ? { title: title.slice(0, 200) } : {}),
    ...(sourceBranch ? { sourceBranch: sourceBranch.slice(0, 100) } : {}),
    ...(targetBranch ? { targetBranch: targetBranch.slice(0, 100) } : {}),
    ...(headSha ? { headSha: headSha.slice(0, 12) } : {}),
    ...(body ? { body: body.slice(0, 400) } : {}),
    ...(cmd ? { command: cmd.slice(0, 300) } : {}),
    ...(url && /^https?:\/\//i.test(url) ? { url } : {}),
  }
}

/** 1. GitHub / GitLab Outbound Tool Approval Card (`tool_approval_context` / `forge_tool_approval`). */
export async function renderForgeToolApprovalCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const allowNode = ctx.nodes.get("allow")
  const denyNode = ctx.nodes.get("deny")
  if (!allowNode || !denyNode) return null

  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const explicitPreview = isRecord(dm.forgePreview) ? dm.forgePreview : null
  const recipients = Array.isArray(dm.recipients) ? dm.recipients.filter(isRecord) : undefined
  const derivedPreview = explicitPreview
    ? explicitPreview
    : extractForgeApprovalPreview(str(dm.toolName), dm.toolInput, recipients)
  const preview = isRecord(derivedPreview) ? derivedPreview : null
  if (!preview) return null

  const forge = str(preview.forge) === "gitlab" ? "gitlab" : "github"
  const forgeName = forge === "gitlab" ? "GitLab" : "GitHub"
  const refPrefix = forge === "gitlab" ? "MR !" : "PR #"
  const operationLabel = str(preview.operationLabel) || `${forgeName} 外发写入`
  const repo = str(preview.repo)
  const thread = str(preview.thread)
  const sourceBranch = str(preview.sourceBranch)
  const targetBranch = str(preview.targetBranch)
  const headSha = str(preview.headSha)
  const title = str(preview.title)
  const body = str(preview.body)
  const command = str(preview.command)
  const url = safeHttpUrl(str(preview.url))
  const additions = typeof preview.additions === "number" ? preview.additions : undefined
  const deletions = typeof preview.deletions === "number" ? preview.deletions : undefined

  const refText = thread
    ? `${refPrefix}${escapeLarkCardText(thread)}${headSha ? ` · ${larkInlineCode(headSha.slice(0, 7))}` : ""}`
    : headSha
      ? larkInlineCode(headSha.slice(0, 7))
      : larkInlineCode(str(dm.toolName).split("__").pop() || str(dm.toolName))

  const branchText =
    sourceBranch && targetBranch
      ? `${larkInlineCode(sourceBranch)} → ${larkInlineCode(targetBranch)}`
      : sourceBranch
        ? larkInlineCode(sourceBranch)
        : "<font color='grey'>默认分支</font>"

  const elements: Record<string, unknown>[] = [
    tileRow([
      {
        label: "目标仓库",
        value: repo ? larkInlineCode(repo) : "<font color='grey'>待识别仓库</font>",
      },
      { label: "目标对象", value: refText },
    ]),
    tileRow([
      { label: "分支流向", value: branchText },
      {
        label: "外发操作",
        value: `<text_tag color='${forge === "gitlab" ? "purple" : "orange"}'>${escapeLarkCardText(operationLabel)}</text_tag>`,
      },
    ]),
  ]

  if (title || body || command) {
    const previewParts: string[] = []
    if (title) previewParts.push(`**${escapeLarkCardText(disarmLarkCardTags(title))}**`)
    if (additions !== undefined || deletions !== undefined) {
      previewParts.push(
        `<font color='green'>+${additions ?? 0}</font> / <font color='red'>-${deletions ?? 0}</font>`
      )
    }
    if (body) previewParts.push(escapeLarkCardText(disarmLarkCardTags(body)))
    if (command) previewParts.push(larkInlineCode(command))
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
            larkNote(command ? "待执行命令预览" : body ? "待发布内容预览" : "变更摘要"),
            larkMarkdown(previewParts.join("\n"), { text_size: "notation" }),
          ],
        },
      ],
    })
  }

  elements.push(larkNote("拒绝后，在新指令之前将停止对该仓库目标继续发起外发写入。"))

  const allowBehaviors = await ctx.callback(allowNode)
  const denyBehaviors = await ctx.callback(denyNode)
  const scopeNode = ctx.nodes.get("allowRequest") ?? ctx.nodes.get("allowSession")
  const scopeBehaviors = scopeNode ? await ctx.callback(scopeNode) : undefined
  const scopeLabel = scopeNode?.id === "allowRequest" ? "本次请求内允许同目标" : "本会话始终允许"

  // Strictly root-level Card JSON 2.0 form
  elements.push({
    tag: "form",
    name: "tool_approval_form",
    vertical_spacing: "8px",
    elements: [
      {
        tag: "input",
        name: "denyReason",
        width: "fill",
        placeholder: {
          tag: "plain_text",
          content: "可选：填写拒绝原因或修改建议（如：先补一条单测再合并）",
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
                name: "forge_allow_submit",
                text: "批准并执行",
                type: "primary_filled",
                size: "small",
                width: "fill",
                icon: LARK_ICON.done,
                formActionType: "submit",
                behaviors: allowBehaviors,
              }),
            ],
          },
          {
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              larkButton({
                name: "forge_deny_submit",
                text: "拒绝并拦截",
                type: "danger_text",
                size: "small",
                width: "fill",
                icon: LARK_ICON.close,
                formActionType: "submit",
                behaviors: denyBehaviors,
              }),
            ],
          },
        ],
      },
    ],
  })

  if (scopeBehaviors || url) {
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
          elements: scopeBehaviors
            ? [
                larkButton({
                  text: scopeLabel,
                  type: "text",
                  size: "tiny",
                  behaviors: scopeBehaviors,
                }),
              ]
            : [larkNote(`${forgeName} 外发审查`)],
        },
        ...(url
          ? [
              {
                tag: "column",
                width: "auto",
                horizontal_align: "right",
                vertical_align: "center",
                elements: [
                  larkButton({
                    text: `在 ${forgeName} 查看`,
                    type: "text",
                    size: "tiny",
                    icon: LARK_ICON.link,
                    behaviors: [{ type: "open_url", default_url: url }],
                  }),
                ],
              },
            ]
          : []),
      ],
    })
  }

  const subtitle = [repo, thread ? `${refPrefix}${thread}` : ""].filter(Boolean).join(" · ")

  return larkCard({
    widthMode: "fill",
    header: {
      title: `${forgeName} 外发授权 · ${operationLabel}`,
      ...(subtitle ? { subtitle } : {}),
      icon: LARK_ICON.approval,
      tone: "warning",
      tags: [
        { text: "待授权", tone: "warning" },
        { text: forgeName, tone: forge === "gitlab" ? "info" : "neutral" },
      ],
    },
    summary: `${forgeName} 外发授权 · ${operationLabel}`,
    elements,
  })
}

/** 2. Provider-Neutral GitHub PR / GitLab MR 9-State Lifecycle Card (`pr_status`). */
export async function renderPrStatusCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const forge = str(dm.forge) === "gitlab" ? "gitlab" : "github"
  const forgeName = forge === "gitlab" ? "GitLab" : "GitHub"
  const refPrefix = forge === "gitlab" ? "MR !" : "PR #"
  const ciLabel = forge === "gitlab" ? "Pipeline" : "CI 检查"
  const status = str(dm.derivedStatus) || "review_pending"
  const repo = str(dm.repo)
  const prNumber = typeof dm.prNumber === "number" ? dm.prNumber : 0
  const title = str(dm.title) || str(ctx.surface.title)
  const url = safeHttpUrl(str(dm.url))
  const sourceBranch = str(dm.sourceBranch)
  const targetBranch = str(dm.targetBranch)
  const headSha = str(dm.headSha)
  const author = str(dm.author)
  const additions = typeof dm.additions === "number" ? dm.additions : undefined
  const deletions = typeof dm.deletions === "number" ? dm.deletions : undefined
  const ciSummary = str(dm.ciSummary) || "unknown"
  const reviewDecision = str(dm.reviewDecision) || "none"
  const mergeableState = str(dm.mergeableState) || "unknown"
  const failedChecks = Array.isArray(dm.failedChecks) ? dm.failedChecks.filter(isRecord) : []
  const unresolvedThreads = Array.isArray(dm.unresolvedThreads)
    ? dm.unresolvedThreads.filter(isRecord)
    : []
  const nudge = isRecord(dm.nudge) ? dm.nudge : null
  const linkedIssue = str(dm.linkedIssueIdentifier)
  const mergeMethod = str(dm.mergeMethod) || "Squash Merge"
  const mergeCommitSha = str(dm.mergeCommitSha)
  const runHref = safeHttpUrl(str(dm.runHref))

  const refTag = prNumber > 0 ? `${refPrefix}${prNumber}` : forge === "gitlab" ? "MR" : "PR"
  const subtitle = [
    repo,
    sourceBranch && targetBranch ? `${sourceBranch} → ${targetBranch}` : sourceBranch,
  ]
    .filter(Boolean)
    .join(" · ")

  const ciPill =
    ciSummary === "passing"
      ? "<text_tag color='green'>全部通过</text_tag>"
      : ciSummary === "failing"
        ? `<text_tag color='red'>${failedChecks.length || 1} 项失败</text_tag>`
        : ciSummary === "pending"
          ? "<text_tag color='blue'>运行中</text_tag>"
          : "<text_tag color='neutral'>暂无检查</text_tag>"

  const reviewPill =
    reviewDecision === "approved"
      ? "<text_tag color='green'>已批准</text_tag>"
      : reviewDecision === "changes_requested"
        ? "<text_tag color='orange'>需修改</text_tag>"
        : "<text_tag color='blue'>待评审</text_tag>"

  const mergePill =
    status === "merged"
      ? `<text_tag color='purple'>${escapeLarkCardText(mergeMethod)}</text_tag>`
      : mergeableState === "conflicting"
        ? "<text_tag color='red'>存在冲突</text_tag>"
        : mergeableState === "behind"
          ? "<text_tag color='orange'>落后基线</text_tag>"
          : mergeableState === "mergeable"
            ? "<text_tag color='green'>无冲突</text_tag>"
            : "<text_tag color='neutral'>检查中</text_tag>"

  const metaParts: string[] = []
  if (headSha) metaParts.push(`提交 ${larkInlineCode(headSha)}`)
  if (author) metaParts.push(`作者 ${larkInlineCode(author)}`)
  const diffPart =
    additions !== undefined || deletions !== undefined
      ? ` · <font color='green'>+${additions ?? 0}</font> <font color='red'>-${deletions ?? 0}</font>`
      : ""

  const elements: Record<string, unknown>[] = [
    larkMarkdown(
      `**${escapeLarkCardText(disarmLarkCardTags(title))}**${metaParts.length || diffPart ? `\n<font color='grey'>${metaParts.join(" · ")}</font>${diffPart}` : ""}`,
      { text_size: "notation" }
    ),
    status === "merged"
      ? tileRow([
          {
            label: "合并方式",
            value: `<text_tag color='purple'>${escapeLarkCardText(mergeMethod)}</text_tag>`,
          },
          {
            label: "合并提交",
            value: mergeCommitSha ? larkInlineCode(mergeCommitSha) : "`merged`",
          },
          ...(linkedIssue
            ? [
                {
                  label: "联动 Issue",
                  value: `<text_tag color='green'>${escapeLarkCardText(linkedIssue)} Done</text_tag>`,
                },
              ]
            : []),
        ])
      : tileRow([
          { label: ciLabel, value: ciPill },
          { label: "Code Review", value: reviewPill },
          { label: "合并状态", value: mergePill },
        ]),
  ]

  if (nudge) {
    const actorName = escapeLarkCardText(disarmLarkCardTags(str(nudge.actorName) || "Agent"))
    const category = larkInlineCode(str(nudge.category) || "feedback")
    const round =
      typeof nudge.generation === "number" ? `（第 ${nudge.generation} 轮自动响应）` : ""
    elements.push(
      larkCallout(
        `**已自动路由修复** · ${actorName} 正在处理 ${category} 反馈${round}。`,
        "info",
        LARK_ICON.bot
      )
    )
  } else if (status === "merge_conflict") {
    elements.push(
      larkCallout(
        "**存在合并冲突** · 当前分支与目标分支冲突，需 Rebase 后重新运行检查。",
        "danger",
        LARK_ICON.warning
      )
    )
  } else if (status === "ci_pending") {
    elements.push(
      larkCallout("**流水线执行中** · 检查完成后将自动更新卡片状态。", "info", LARK_ICON.waiting)
    )
  }

  if (failedChecks.length > 0) {
    const lines = failedChecks.map((check) => {
      const name = escapeLarkCardText(disarmLarkCardTags(str(check.name) || "check"))
      const tail = str(check.logTail)
        ? ` — ${escapeLarkCardText(disarmLarkCardTags(str(check.logTail)))}`
        : ""
      return `- **${name}**${tail}`
    })
    elements.push(
      larkCollapsiblePanel({
        title: `查看 ${failedChecks.length} 个失败的 ${ciLabel} 详情`,
        expanded: true,
        backgroundColor: "orange-50",
        elements: [larkMarkdown(lines.join("\n"), { text_size: "notation" })],
      })
    )
  }

  if (unresolvedThreads.length > 0) {
    const lines = unresolvedThreads.map((t, i) => {
      const loc = str(t.path)
        ? `${larkInlineCode(`${str(t.path)}${typeof t.line === "number" ? `:${t.line}` : ""}`)} — `
        : ""
      return `${i + 1}. ${loc}${escapeLarkCardText(disarmLarkCardTags(str(t.body)))}`
    })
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
            larkNote(`未解决评审线程（${unresolvedThreads.length} 条）`),
            larkMarkdown(lines.join("\n"), { text_size: "notation" }),
          ],
        },
      ],
    })
  }

  // Action buttons (including any Notification Center actions if present)
  const actionCols: Record<string, unknown>[] = []
  if (url) {
    actionCols.push({
      tag: "column",
      width: "auto",
      elements: [
        larkButton({
          text: `在 ${forgeName} 查看 ${forge === "gitlab" ? "MR" : "PR"}`,
          type: "primary_filled",
          size: "small",
          icon: LARK_ICON.link,
          behaviors: [{ type: "open_url", default_url: url }],
        }),
      ],
    })
  }
  for (const [nodeId, node] of ctx.nodes) {
    if (!nodeId.startsWith("action_") || node.component !== "Button") continue
    const behaviors = await ctx.callback(node)
    actionCols.push({
      tag: "column",
      width: "auto",
      elements: [
        larkButton({
          text: clampButtonText(str(node.raw.text), "执行"),
          type: actionCols.length === 0 ? "primary_filled" : "default",
          size: "small",
          behaviors,
        }),
      ],
    })
  }
  if (runHref) {
    actionCols.push({
      tag: "column",
      width: "auto",
      elements: [
        larkButton({
          text: "运行详情",
          type: "text",
          size: "small",
          behaviors: [{ type: "open_url", default_url: larkSidebarUrl(runHref) }],
        }),
      ],
    })
  }
  if (actionCols.length > 0) {
    elements.push({ tag: "hr", margin: "2px 0 0 0" })
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: actionCols,
    })
  }

  // Purple universal merged terminal header (Card JSON 2.0 supports template: "purple")
  if (status === "merged") {
    return {
      schema: "2.0",
      config: {
        update_multi: true,
        width_mode: "fill",
        summary: { content: `${refTag} 已合并 · ${title}` },
      },
      header: {
        template: "purple",
        icon: { tag: "standard_icon", token: LARK_ICON.success, color: "purple" },
        title: {
          tag: "plain_text",
          content: `${refTag} · 已合并${targetBranch ? `至 ${targetBranch}` : ""}`,
        },
        ...(subtitle ? { subtitle: { tag: "plain_text", content: subtitle } } : {}),
        text_tag_list: [
          { tag: "text_tag", text: { tag: "plain_text", content: "已合并" }, color: "purple" },
          ...(linkedIssue
            ? [
                {
                  tag: "text_tag",
                  text: { tag: "plain_text", content: `${linkedIssue} 已完成` },
                  color: "green",
                },
              ]
            : []),
        ],
      },
      body: { padding: "12px 16px 14px 16px", vertical_spacing: "10px", elements },
    }
  }

  const headerMap: Record<
    string,
    { titleSuffix: string; tone: LarkCardTone; icon: LarkIcon; tags: LarkHeaderTag[] }
  > = {
    draft: {
      titleSuffix: "草稿已创建",
      tone: "neutral",
      icon: LARK_ICON.todo,
      tags: [{ text: "Draft", tone: "neutral" }],
    },
    ci_pending: {
      titleSuffix: `${ciLabel}执行中`,
      tone: "info",
      icon: LARK_ICON.waiting,
      tags: [{ text: `${ciLabel}运行中`, tone: "info" }],
    },
    ci_failed: {
      titleSuffix: `${ciLabel}失败${nudge ? "，已自动派发修复" : ""}`,
      tone: "danger",
      icon: LARK_ICON.error,
      tags: [
        { text: `${ciLabel}失败`, tone: "danger" },
        ...(nudge ? [{ text: "自动自愈中", tone: "info" as LarkCardTone }] : []),
      ],
    },
    changes_requested: {
      titleSuffix: "收到代码评审修改意见",
      tone: "warning",
      icon: LARK_ICON.warning,
      tags: [
        { text: "需修改", tone: "warning" },
        ...(unresolvedThreads.length > 0
          ? [{ text: `${unresolvedThreads.length} 条未解决`, tone: "neutral" as LarkCardTone }]
          : []),
      ],
    },
    merge_conflict: {
      titleSuffix: "存在合并冲突，需要 Rebase",
      tone: "danger",
      icon: LARK_ICON.error,
      tags: [{ text: "合并冲突", tone: "danger" }],
    },
    review_pending: {
      titleSuffix: "等待人工 Code Review",
      tone: "info",
      icon: LARK_ICON.info,
      tags: [
        ...(ciSummary === "passing"
          ? [{ text: `${ciLabel}通过`, tone: "success" as LarkCardTone }]
          : []),
        { text: "待 Review", tone: "info" },
      ],
    },
    approved: {
      titleSuffix: "评审已批准，可合并",
      tone: "success",
      icon: LARK_ICON.success,
      tags: [
        { text: "Approved", tone: "success" },
        { text: "可合并", tone: "success" },
      ],
    },
    mergeable: {
      titleSuffix: "检查全部通过，可合并",
      tone: "success",
      icon: LARK_ICON.success,
      tags: [
        ...(forge === "gitlab" ? [{ text: "GitLab MR", tone: "info" as LarkCardTone }] : []),
        { text: "可合并", tone: "success" },
      ],
    },
    closed: {
      titleSuffix: "已关闭（未合并）",
      tone: "neutral",
      icon: LARK_ICON.stop,
      tags: [{ text: "已关闭", tone: "neutral" }],
    },
  }

  const hdr = headerMap[status] ?? headerMap.review_pending
  return larkCard({
    widthMode: "fill",
    header: {
      title: `${refTag} · ${hdr.titleSuffix}`,
      ...(subtitle ? { subtitle } : {}),
      icon: hdr.icon,
      tone: hdr.tone,
      tags: hdr.tags.slice(0, 3),
    },
    summary: `${refTag} · ${hdr.titleSuffix}`,
    elements,
  })
}

/** 3. Stacked PR / Multi-Repo Delivery 6-State Card (`stack_delivery_approval`). */
export async function renderStackDeliveryCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const state = str(dm.state) || "awaiting_approval"
  const teamName = str(dm.teamName) || "Agent Team"
  const runId = str(dm.runId)
  const workbenchHref = safeHttpUrl(str(dm.workbenchHref))
  const layers = Array.isArray(dm.layers) ? dm.layers.filter(isRecord) : []

  if (state === "refused") {
    return compactReceiptCard({
      icon: LARK_ICON.close,
      color: "grey",
      text: `**已拒绝代码交付审批** · ${layers.length || "全部"} 个分支保留在本地工作区，本轮仓库外发已冻结`,
      summary: "已拒绝代码交付审批",
      ...(workbenchHref ? { linkText: "工作台查看", linkUrl: larkSidebarUrl(workbenchHref) } : {}),
    })
  }

  const elements: Record<string, unknown>[] = []

  if (state === "revision_changed") {
    const approvedSha = larkInlineCode(str(dm.approvedSha).slice(0, 7) || "unknown")
    const currentSha = larkInlineCode(str(dm.currentSha).slice(0, 7) || "latest")
    const compareUrl = safeHttpUrl(str(dm.compareUrl))
    elements.push(
      larkCallout(
        `**安全拦截（Head SHA 漂移）** · 审批后分支最新提交从 ${approvedSha} 变更为 ${currentSha}，系统已自动拒绝合并，请审查新增改动后再重新批准。`,
        "warning",
        LARK_ICON.warning
      ),
      tileRow([
        { label: "原批准 SHA", value: approvedSha },
        { label: "当前远端 SHA", value: currentSha },
      ])
    )
    if (compareUrl) {
      elements.push(
        larkButton({
          text: "对比新增提交 Diff",
          type: "default",
          size: "small",
          icon: LARK_ICON.link,
          behaviors: [{ type: "open_url", default_url: compareUrl }],
        })
      )
    }
  } else if (layers.length > 0) {
    // Strictly root-level Card JSON 2.0 `table`! (`markdown` data_type supports inline backticks)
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
        { name: "repo", display_name: "层序 / 仓库", data_type: "markdown", width: "28%" },
        { name: "branch", display_name: "分支流向", data_type: "markdown", width: "36%" },
        { name: "diff", display_name: "变更", data_type: "lark_md", width: "16%" },
        { name: "status", display_name: "状态", data_type: "lark_md", width: "20%" },
      ],
      rows: layers.map((layer, idx) => {
        const layerStatus = str(layer.status)
        const prNum =
          typeof layer.pullRequestNumber === "number" ? layer.pullRequestNumber : undefined
        const statusMd =
          layerStatus === "published"
            ? `<text_tag color='green'>${prNum ? `✓ PR #${prNum}` : "✓ 已发布"}</text_tag>`
            : layerStatus === "publishing"
              ? "<text_tag color='blue'>⏳ 推送中</text_tag>"
              : layerStatus === "failed"
                ? "<text_tag color='red'>✕ 失败</text_tag>"
                : layerStatus === "paused"
                  ? "<text_tag color='neutral'>⏸ 已暂停</text_tag>"
                  : "<text_tag color='orange'>待发布</text_tag>"
        const add = typeof layer.additions === "number" ? layer.additions : undefined
        const del = typeof layer.deletions === "number" ? layer.deletions : undefined
        return {
          repo: `**#${typeof layer.index === "number" ? layer.index : idx + 1}** ${larkInlineCode(str(layer.repo))}`,
          branch: `${larkInlineCode(str(layer.sourceBranch))} → ${larkInlineCode(str(layer.targetBranch))}`,
          diff:
            add !== undefined || del !== undefined
              ? `<font color='green'>+${add ?? 0}</font> <font color='red'>-${del ?? 0}</font>`
              : "—",
          status: statusMd,
        }
      }),
    })
  }

  if (state === "partial_failed" && str(dm.failureDetail)) {
    elements.push(
      larkCallout(
        `**中断原因** · ${escapeLarkCardText(disarmLarkCardTags(str(dm.failureDetail)))}`,
        "danger",
        LARK_ICON.error
      )
    )
  }

  // Wire any notification action buttons (e.g. approve / refuse / retry)
  const approveNode = ctx.nodes.get("action_approve")
  const rejectNode = ctx.nodes.get("action_reject")
  if (
    approveNode &&
    rejectNode &&
    (state === "awaiting_approval" || state === "revision_changed")
  ) {
    const approveBehaviors = await ctx.callback(approveNode)
    const rejectBehaviors = await ctx.callback(rejectNode)
    elements.push({
      tag: "form",
      name: "stack_delivery_approval_form",
      vertical_spacing: "8px",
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
              elements: [
                larkButton({
                  name: "stack_approve_submit",
                  text: state === "revision_changed" ? "确认新提交并批准" : "批准并发布全部 PR",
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
                  name: "stack_reject_submit",
                  text: "拒绝发布",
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
  } else if (state === "revision_changed") {
    elements.push(larkNote("请在桌面端交付中心核对最新提交 Diff 后重新批准合并。"))
  }

  if (workbenchHref) {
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
          elements: [larkNote("桌面端交付中心与飞书审批状态双向同步")],
        },
        {
          tag: "column",
          width: "auto",
          horizontal_align: "right",
          vertical_align: "center",
          elements: [
            larkButton({
              text: "工作台审查 Diff",
              type: "text",
              size: "tiny",
              icon: LARK_ICON.link,
              behaviors: [{ type: "open_url", default_url: larkSidebarUrl(workbenchHref) }],
            }),
          ],
        },
      ],
    })
  }

  const hdrMap: Record<
    string,
    { title: string; tone: LarkCardTone; icon: LarkIcon; tags: LarkHeaderTag[] }
  > = {
    awaiting_approval: {
      title: `代码交付审批 · 待发布 ${layers.length} 个关联 PR`,
      tone: "warning",
      icon: LARK_ICON.approval,
      tags: [
        { text: "待审批", tone: "warning" },
        { text: "Stacked PR", tone: "info" },
      ],
    },
    publishing: {
      title: "正在按层序发布 PR 栈",
      tone: "info",
      icon: LARK_ICON.waiting,
      tags: [{ text: "发布中", tone: "info" }],
    },
    completed: {
      title: `代码交付已完成 · ${layers.length} 个 PR 已发布`,
      tone: "success",
      icon: LARK_ICON.success,
      tags: [{ text: "全部已发布", tone: "success" }],
    },
    partial_failed: {
      title: "代码交付部分中断 · 支持断点续推",
      tone: "danger",
      icon: LARK_ICON.error,
      tags: [
        { text: "部分失败", tone: "danger" },
        { text: "可续推", tone: "info" },
      ],
    },
    revision_changed: {
      title: "审批已失效 · 检测到新的提交变更",
      tone: "warning",
      icon: LARK_ICON.warning,
      tags: [
        { text: "修订变更", tone: "warning" },
        { text: "需重审", tone: "danger" },
      ],
    },
  }

  const hdr = hdrMap[state] ?? hdrMap.awaiting_approval
  return larkCard({
    widthMode: "fill",
    header: {
      title: hdr.title,
      subtitle: [teamName, runId ? `Run ${runId.slice(0, 8)}` : ""].filter(Boolean).join(" · "),
      icon: hdr.icon,
      tone: hdr.tone,
      tags: hdr.tags,
    },
    summary: hdr.title,
    elements: elements.length ? elements : [larkNote("无附加详情")],
  })
}

/** 4. Clean semantic Notification Center card (`notification:` without specialized cardKind). */
export async function renderGenericNotificationCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const level = str(dm.level) || "info"
  const title = str(ctx.surface.title) || "系统通知"
  const body = str(ctx.nodes.get("body")?.raw.text).trim()
  const openHref = safeHttpUrl(str(ctx.nodes.get("open")?.raw.href))

  const tone: LarkCardTone =
    level === "error" || level === "critical"
      ? "danger"
      : level === "warning"
        ? "warning"
        : level === "success"
          ? "success"
          : "info"
  const icon =
    tone === "danger"
      ? LARK_ICON.error
      : tone === "warning"
        ? LARK_ICON.warning
        : tone === "success"
          ? LARK_ICON.success
          : LARK_ICON.info

  const elements: Record<string, unknown>[] = []
  if (body) {
    elements.push(larkMarkdown(escapeLarkCardText(disarmLarkCardTags(body))))
  }

  const actionCols: Record<string, unknown>[] = []
  for (const [nodeId, node] of ctx.nodes) {
    if (!nodeId.startsWith("action_") || node.component !== "Button") continue
    const behaviors = await ctx.callback(node)
    actionCols.push({
      tag: "column",
      width: "auto",
      elements: [
        larkButton({
          text: clampButtonText(str(node.raw.text), "查看"),
          type: node.raw.variant === "primary" ? "primary_filled" : "default",
          size: "small",
          behaviors,
        }),
      ],
    })
  }
  if (openHref) {
    actionCols.push({
      tag: "column",
      width: "auto",
      elements: [
        larkButton({
          text: "查看详情",
          type: actionCols.length === 0 ? "primary_filled" : "text",
          size: "small",
          icon: LARK_ICON.link,
          behaviors: [{ type: "open_url", default_url: larkSidebarUrl(openHref) }],
        }),
      ],
    })
  }
  if (actionCols.length > 0) {
    elements.push({ tag: "hr", margin: "2px 0 0 0" })
    elements.push({
      tag: "column_set",
      flex_mode: "flow",
      horizontal_spacing: "8px",
      columns: actionCols,
    })
  }

  return larkCard({
    widthMode: "fill",
    header: {
      title: disarmLarkCardTags(title),
      icon,
      tone,
      tags: [
        {
          text:
            tone === "danger"
              ? "需处理"
              : tone === "warning"
                ? "提醒"
                : tone === "success"
                  ? "完成"
                  : "通知",
          tone,
        },
      ],
    },
    summary: title,
    elements: elements.length ? elements : [larkNote("无附加详情")],
  })
}

/**
 * 5. Scheduled Task Execution & Exception 6-State Card (`scheduler_event`):
 *    `start` / `progress` (running) | `complete` | `complete` + `isLate` (catch-up)
 *    | `needs-approval` | `error` | `auto-paused` (circuit breaker).
 */
export async function renderSchedulerEventCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const eventType = str(dm.eventType) || "complete"
  const taskId = str(dm.taskId)
  const shortId = taskId ? `#${taskId.slice(0, 8)}` : ""
  const taskName = str(dm.taskName) || str(ctx.surface.title) || "定时任务"
  const isLate = dm.isLate === true
  const scheduledFor = str(dm.scheduledFor)
  const durationMs = typeof dm.durationMs === "number" ? dm.durationMs : undefined
  const runCount = typeof dm.runCount === "number" ? dm.runCount : 0
  const successCount = typeof dm.successCount === "number" ? dm.successCount : 0
  const consecutiveFailures =
    typeof dm.consecutiveFailures === "number" ? dm.consecutiveFailures : 0
  const maxFailures = typeof dm.maxFailures === "number" ? dm.maxFailures : undefined
  const nextRunAt = typeof dm.nextRunAt === "number" ? dm.nextRunAt : undefined
  const errText = str(dm.error).trim()
  const bodySummary = str(ctx.nodes.get("body")?.raw.text).trim()
  const openHref = safeHttpUrl(str(ctx.nodes.get("open")?.raw.href))

  const durationLabel =
    durationMs !== undefined
      ? durationMs < 1000
        ? `${durationMs}ms`
        : `${(durationMs / 1000).toFixed(1)}s`
      : undefined

  const elements: Record<string, unknown>[] = []
  let headerTitle = `定时报告 · ${taskName}`
  let tone: LarkCardTone = "info"
  let icon: LarkIcon = LARK_ICON.calendar
  let tags: LarkHeaderTag[] = []

  if (eventType === "start" || eventType === "progress") {
    headerTitle = `定时任务执行中 · ${taskName}`
    tone = "info"
    icon = LARK_ICON.waiting
    tags = [
      { text: "执行中", tone: "info" },
      ...(runCount > 0 ? [{ text: `第 ${runCount + 1} 次`, tone: "neutral" as LarkCardTone }] : []),
    ]
    elements.push(
      tileRow([
        {
          label: "触发方式",
          value: `<text_tag color='blue'>${escapeLarkCardText(str(dm.triggerType) || "定时计划")}</text_tag>`,
        },
        {
          label: "历史运行",
          value: runCount > 0 ? `${successCount}/${runCount} 成功` : "首次执行",
        },
      ]),
      larkCallout("**正在执行定时任务** · 完成后将自动推送执行结果。", "info", LARK_ICON.waiting)
    )
  } else if (eventType === "complete") {
    headerTitle = `定时报告 · ${taskName}`
    tone = isLate ? "info" : "success"
    icon = LARK_ICON.success
    tags = isLate
      ? [
          { text: "延迟补发", tone: "warning" },
          { text: "执行成功", tone: "success" },
        ]
      : [
          { text: "执行成功", tone: "success" },
          ...(durationLabel
            ? [{ text: `耗时 ${durationLabel}`, tone: "neutral" as LarkCardTone }]
            : []),
        ]
    if (isLate) {
      elements.push(
        larkCallout(
          `**延迟送达（Catch-up）** · ${scheduledFor ? `原定执行窗口为 ${escapeLarkCardText(scheduledFor)}，` : ""}主机恢复后自动补发，以下内容反映补发时刻状态。`,
          "warning",
          LARK_ICON.waiting
        )
      )
    }
    if (bodySummary) {
      elements.push(larkMarkdown(escapeLarkCardText(disarmLarkCardTags(bodySummary))))
    }
  } else if (eventType === "needs-approval") {
    headerTitle = `定时任务挂起 · 需要人工授权`
    tone = "warning"
    icon = LARK_ICON.approval
    tags = [
      { text: "等待授权", tone: "warning" },
      { text: "未计入失败", tone: "neutral" },
    ]
    elements.push(
      tileRow([
        { label: "任务名称", value: escapeLarkCardText(disarmLarkCardTags(taskName)) },
        { label: "重试策略", value: "<text_tag color='orange'>不自动重试</text_tag>" },
      ]),
      larkCallout(
        `**无人值守权限拦截** · 任务停在需要人工审批的高风险步骤${errText ? `（${larkInlineCode(errText)}）` : ""}，已安全挂起且**不会触发失败熔断**。完成授权后可一键重跑。`,
        "warning",
        LARK_ICON.approval
      )
    )
  } else if (eventType === "auto-paused") {
    headerTitle = `定时任务已自动熔断暂停`
    tone = "danger"
    icon = LARK_ICON.stop
    tags = [
      { text: "已自动熔断", tone: "danger" },
      {
        text: maxFailures
          ? `连续失败 ${consecutiveFailures}/${maxFailures}`
          : `连续失败 ${consecutiveFailures} 次`,
        tone: "warning",
      },
    ]
    elements.push(
      larkCallout(
        `**熔断保护已触发** · 任务「${escapeLarkCardText(disarmLarkCardTags(taskName))}」已连续失败 **${consecutiveFailures || maxFailures || 3} 次**，系统已自动暂停调度以防持续报错与无效消耗。`,
        "danger",
        LARK_ICON.warning
      ),
      tileRow([
        { label: "当前状态", value: "<text_tag color='red'>已熔断暂停</text_tag>" },
        {
          label: "历史统计",
          value: runCount > 0 ? `${successCount}/${runCount} 成功` : "暂无成功记录",
        },
      ])
    )
    if (errText) {
      elements.push(
        larkCollapsiblePanel({
          title: "查看最近一次失败原因",
          expanded: true,
          backgroundColor: "orange-50",
          elements: [
            larkMarkdown(larkInlineCode(errText), {
              text_size: "notation",
            }),
          ],
        })
      )
    }
  } else {
    // error
    headerTitle = `定时任务执行失败 · ${taskName}`
    tone = "danger"
    icon = LARK_ICON.error
    const remaining = maxFailures ? Math.max(0, maxFailures - consecutiveFailures) : undefined
    tags = [
      { text: "执行失败", tone: "danger" },
      ...(consecutiveFailures > 0
        ? [
            {
              text: maxFailures
                ? `连续失败 ${consecutiveFailures}/${maxFailures}`
                : `连续失败 ${consecutiveFailures} 次`,
              tone: "warning" as LarkCardTone,
            },
          ]
        : []),
    ]
    elements.push(
      tileRow([
        {
          label: "熔断预警",
          value:
            remaining !== undefined && remaining > 0
              ? `<text_tag color='red'>再失败 ${remaining} 次自动暂停</text_tag>`
              : "<text_tag color='red'>执行异常</text_tag>",
        },
        {
          label: "下次计划运行",
          value: nextRunAt ? larkLocalDateTimePair(nextRunAt) : "待下个窗口",
        },
      ])
    )
    if (errText) {
      elements.push(
        larkCollapsiblePanel({
          title: "查看脱敏错误详情",
          expanded: true,
          backgroundColor: "orange-50",
          elements: [
            larkMarkdown(larkInlineCode(errText), {
              text_size: "notation",
            }),
          ],
        })
      )
    }
  }

  // Action buttons mapped from NotificationRecord.actions
  const actionLabelMap: Record<string, { text: string; icon?: LarkIcon }> = {
    resume: { text: "修复完成 · 恢复调度", icon: LARK_ICON.resume },
    run_now: {
      text:
        eventType === "error"
          ? "立即手动重试"
          : eventType === "needs-approval"
            ? "已授权，立即重跑"
            : "立即再跑一次",
      icon: LARK_ICON.refresh,
    },
    pause: { text: "暂停此任务", icon: LARK_ICON.pause },
  }
  const actionCols: Record<string, unknown>[] = []
  for (const [nodeId, node] of ctx.nodes) {
    if (!nodeId.startsWith("action_") || node.component !== "Button") continue
    const actionKey = nodeId.slice("action_".length)
    const behaviors = await ctx.callback(node)
    const mapped = actionLabelMap[actionKey]
    actionCols.push({
      tag: "column",
      width: "auto",
      elements: [
        larkButton({
          text: clampButtonText(mapped?.text ?? str(node.raw.text), "执行"),
          type: node.raw.variant === "primary" ? "primary_filled" : "default",
          size: "small",
          ...(mapped?.icon ? { icon: mapped.icon } : {}),
          behaviors,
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

  const safeTaskFooter = escapeLarkCardText(disarmLarkCardTags(shortId || taskName))
  const footerText =
    nextRunAt && eventType !== "auto-paused"
      ? `下次计划运行：${larkLocalDateTimePair(nextRunAt)}`
      : eventType === "auto-paused"
        ? "修复原因后点击「恢复调度」即可重置失败计数"
        : `任务 ${safeTaskFooter}`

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
        elements: [larkNote(footerText)],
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
                  text: "调度中心",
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

  const subtitle = [shortId, taskName, durationLabel ? `耗时 ${durationLabel}` : ""]
    .filter(Boolean)
    .join(" · ")

  return larkCard({
    widthMode: "fill",
    header: {
      title: disarmLarkCardTags(headerTitle),
      subtitle: disarmLarkCardTags(subtitle),
      icon,
      tone,
      tags: tags.slice(0, 3),
    },
    summary: headerTitle,
    elements,
  })
}
