/**
 * Dedicated Feishu Card JSON 2.0 renderers for remaining HITL confirmation
 * surfaces:
 *   1. `renderSkillConfirmCard`     — Built-in skill parameter confirmation (2×2 tiles, fixes literal `**` bug)
 *   2. `renderRoomHandoffCard`      — Squad room hand-off (single-language Chinese + interactive_container picker)
 *   3. `renderWorkflowApprovalCard` — Workflow launch / fan-out approvals (eliminates bilingual wall of text)
 *   4. `renderMediaGrantCard`       — Attachment/media privacy consent card (scope tiles + clean action hierarchy)
 *
 * Strictly Card JSON 2.0 compliant, using `disarmLarkCardTags` & `escapeLarkCardText`.
 */

import {
  LARK_ICON,
  escapeLarkCardText,
  larkButton,
  larkCallout,
  larkCard,
  larkInteractiveContainer,
  larkMarkdown,
  larkNote,
  type LarkHeaderTag,
} from "./card-kit"
import { chineseHalf } from "./command-cards"
import type { StructuredLarkCardContext } from "./structured-cards"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function str(value: unknown): string {
  return typeof value === "string" ? value : ""
}

function clampLabel(text: string, fallback: string): string {
  const clean = text.replace(/[\r\n]+/g, " ").trim()
  if (!clean) return fallback
  return clean.length > 60 ? `${clean.slice(0, 59)}…` : clean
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

/** 1. Built-in Skill Confirmation Card (`skill_confirm`). */
export async function renderSkillConfirmCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const confirmNode = ctx.nodes.get("btn_confirm")
  const cancelNode = ctx.nodes.get("btn_cancel")
  if (!confirmNode || !cancelNode) return null

  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const title = str(dm.title).trim() || str(ctx.surface.title) || "技能执行确认"
  const summary = str(dm.summary).trim()
  const details = Array.isArray(dm.details)
    ? dm.details
        .filter(isRecord)
        .map((d) => ({
          label: str(d.label).trim(),
          value: str(d.value).trim(),
        }))
        .filter((d) => d.label && d.value)
    : []

  const rawConfirm = chineseHalf(str(dm.confirmLabel) || str(confirmNode.raw.text)).trim()
  const rawCancel = chineseHalf(str(dm.cancelLabel) || str(cancelNode.raw.text)).trim()
  const confirmText =
    !rawConfirm || /^confirm$/i.test(rawConfirm) ? "确认执行" : clampLabel(rawConfirm, "确认执行")
  const cancelText =
    !rawCancel || /^cancel$/i.test(rawCancel) ? "取消" : clampLabel(rawCancel, "取消")

  const elements: Record<string, unknown>[] = []
  if (summary) {
    elements.push(larkMarkdown(escapeLarkCardText(summary)))
  }

  for (let idx = 0; idx < details.length; idx += 2) {
    const pair = details.slice(idx, idx + 2).map((item) => ({
      label: item.label,
      value: escapeLarkCardText(item.value),
    }))
    elements.push(tileRow(pair))
  }

  const confirmBehaviors = await ctx.callback(confirmNode)
  const cancelBehaviors = await ctx.callback(cancelNode)

  if (elements.length > 0) {
    elements.push({ tag: "hr", margin: "2px 0 0 0" })
  }
  elements.push({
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
            text: confirmText,
            type: "primary_filled",
            size: "small",
            width: "fill",
            icon: LARK_ICON.done,
            behaviors: confirmBehaviors,
          }),
        ],
      },
      {
        tag: "column",
        width: "weighted",
        weight: 1,
        elements: [
          larkButton({
            text: cancelText,
            type: "danger_text",
            size: "small",
            width: "fill",
            icon: LARK_ICON.close,
            behaviors: cancelBehaviors,
          }),
        ],
      },
    ],
  })

  return larkCard({
    widthMode: "fill",
    header: {
      title,
      subtitle: "技能执行前参数核对",
      icon: LARK_ICON.approval,
      tone: "warning",
      tags: [{ text: "技能确认", tone: "warning" }],
    },
    summary: `技能确认 · ${title}`,
    elements,
  })
}

/** 2. Squad Room Handoff Card (`room_handoff`). */
export async function renderRoomHandoffCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const declineNode = ctx.nodes.get("decline")
  if (!declineNode) return null

  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const proposer = str(dm.proposerName).trim() || "成员"
  const brief = str(dm.brief).trim()
  const choices = Array.isArray(dm.choices) ? dm.choices.filter(isRecord) : []
  const isNamed = dm.named === true && choices.length > 0
  const moreSquads = dm.moreSquads === true
  const namedSquad = isNamed ? str(choices[0]?.name).trim() : ""

  const elements: Record<string, unknown>[] = []
  if (brief) {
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
          elements: [larkNote("转交任务摘要"), larkMarkdown(escapeLarkCardText(brief))],
        },
      ],
    })
  }

  const declineBehaviors = await ctx.callback(declineNode)

  if (isNamed) {
    const confirmNode = ctx.nodes.get("confirm0")
    if (!confirmNode) return null
    const confirmBehaviors = await ctx.callback(confirmNode)
    if (elements.length > 0) {
      elements.push({ tag: "hr", margin: "2px 0 0 0" })
    }
    elements.push({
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
              text: "确认转交并启动",
              type: "primary_filled",
              size: "small",
              width: "fill",
              icon: LARK_ICON.done,
              behaviors: confirmBehaviors,
            }),
          ],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          elements: [
            larkButton({
              text: "暂不转交",
              type: "danger_text",
              size: "small",
              width: "fill",
              icon: LARK_ICON.close,
              behaviors: declineBehaviors,
            }),
          ],
        },
      ],
    })
  } else if (choices.length > 0) {
    const choiceCards: Record<string, unknown>[] = []
    for (let idx = 0; idx < choices.length; idx++) {
      const btnNode = ctx.nodes.get(`confirm${idx}`)
      if (!btnNode) continue
      const behaviors = await ctx.callback(btnNode)
      const squadName = str(choices[idx]?.name).trim() || `小队 ${idx + 1}`
      const isFirst = choiceCards.length === 0
      choiceCards.push(
        larkInteractiveContainer({
          hasBorder: true,
          borderColor: isFirst ? "blue" : "grey",
          backgroundStyle: isFirst ? "blue-50" : "default",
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
                      `👥 **${escapeLarkCardText(squadName)}**${isFirst ? " <text_tag color='blue'>推荐</text_tag>" : ""}`,
                      { text_size: "notation" }
                    ),
                  ],
                },
                {
                  tag: "column",
                  width: "auto",
                  horizontal_align: "right",
                  vertical_align: "center",
                  elements: [larkMarkdown(`\`${choiceCards.length + 1}\``)],
                },
              ],
            },
          ],
        })
      )
    }
    if (choiceCards.length === 0) return null
    elements.push(
      larkNote("点击下方任一小队立即承接并启动："),
      ...choiceCards,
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
            elements: [
              larkNote(moreSquads ? "更多小队可在桌面端工作台选择" : "点击任一小队卡片即刻派发"),
            ],
          },
          {
            tag: "column",
            width: "auto",
            horizontal_align: "right",
            vertical_align: "center",
            elements: [
              larkButton({
                text: "暂不转交",
                type: "danger_text",
                size: "small",
                icon: LARK_ICON.close,
                behaviors: declineBehaviors,
              }),
            ],
          },
        ],
      }
    )
  } else {
    elements.push(
      larkCallout("当前工作区尚无可用小队，请先在桌面端创建一个小队。", "warning", LARK_ICON.info),
      larkButton({
        text: "关闭提示",
        type: "default",
        size: "small",
        behaviors: declineBehaviors,
      })
    )
  }

  return larkCard({
    widthMode: "fill",
    header: {
      title: isNamed ? `转交小队 · ${namedSquad}` : "选择承接小队",
      subtitle: `由 ${proposer} 建议转交`,
      icon: LARK_ICON.member,
      tone: "info",
      tags: [
        { text: "小队转交", tone: "info" },
        ...(!isNamed && choices.length > 0
          ? [{ text: `${choices.length} 个候选`, tone: "neutral" as const }]
          : []),
      ],
    },
    summary: isNamed ? `转交小队 · ${namedSquad}` : "选择承接小队",
    elements,
  })
}

/** 3. Workflow Launch / Fan-Out Approval Card (`workflow_approval` / `wfsurf:` / `wffanout:`). */
export async function renderWorkflowApprovalCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const approveNode = ctx.nodes.get("approve")
  const cancelNode = ctx.nodes.get("cancel")
  if (!approveNode || !cancelNode) return null

  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const workflowName = str(dm.workflowName).trim() || str(ctx.surface.title) || "工作流"
  const isFanout = ctx.surfaceId.startsWith("wffanout:")
  const rawSummary = str(dm.summary).trim() || str(ctx.nodes.get("summary")?.raw.text).trim()

  // Parse structured lines cleanly even for surfaces built without explicit meta
  let suggestMode = dm.suggestMode === true
  let operatorOnly = dm.operatorOnly === true
  let requestText = str(dm.requestText).trim()
  const descLines: string[] = []
  if (str(dm.workflowDescription).trim()) {
    descLines.push(str(dm.workflowDescription).trim())
  }
  if (!dm.workflowDescription && !dm.requestText && rawSummary) {
    for (const rawLine of rawSummary.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      if (/^此会话为建议模式/.test(line)) {
        suggestMode = true
        continue
      }
      if (/^仅操作员可批准/.test(line)) {
        operatorOnly = true
        continue
      }
      const reqMatch = /^触发消息(?:\s*\/\s*Request)?[:：]\s*(.+)$/i.exec(line)
      if (reqMatch?.[1]) {
        requestText = reqMatch[1].trim()
        continue
      }
      descLines.push(chineseHalf(line))
    }
  }

  const tags: LarkHeaderTag[] = [{ text: isFanout ? "扇出审批" : "工作流审批", tone: "warning" }]
  if (suggestMode) tags.push({ text: "建议模式", tone: "info" })
  if (operatorOnly) tags.push({ text: "仅操作员", tone: "neutral" })

  const elements: Record<string, unknown>[] = []
  if (suggestMode || operatorOnly) {
    const noticeParts: string[] = []
    if (suggestMode) noticeParts.push("**建议模式门禁** · 工作流需人工批准后才会启动。")
    if (operatorOnly) noticeParts.push("仅操作员可批准启动此工作流，外部提问方不可自行批准。")
    elements.push(larkCallout(noticeParts.join("\n"), "warning", LARK_ICON.warning))
  }

  if (descLines.length > 0) {
    elements.push(larkMarkdown(descLines.map((l) => escapeLarkCardText(l)).join("\n")))
  }

  if (requestText) {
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
            larkNote("触发消息预览"),
            larkMarkdown(escapeLarkCardText(requestText), {
              text_size: "notation",
            }),
          ],
        },
      ],
    })
  }

  const approveBehaviors = await ctx.callback(approveNode)
  const cancelBehaviors = await ctx.callback(cancelNode)
  const rawApproveLabel = chineseHalf(str(approveNode.raw.text))
  const rawCancelLabel = chineseHalf(str(cancelNode.raw.text))
  const approveLabel =
    !rawApproveLabel || /^approve$/i.test(rawApproveLabel)
      ? isFanout
        ? "批准批量执行"
        : "批准启动工作流"
      : clampLabel(rawApproveLabel, "批准执行")
  const cancelLabel =
    !rawCancelLabel || /^cancel$/i.test(rawCancelLabel)
      ? "拒绝"
      : clampLabel(rawCancelLabel, "拒绝")

  if (elements.length > 0) {
    elements.push({ tag: "hr", margin: "2px 0 0 0" })
  }
  elements.push({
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
            text: approveLabel,
            type: "primary_filled",
            size: "small",
            width: "fill",
            icon: LARK_ICON.done,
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
            text: cancelLabel,
            type: "danger_text",
            size: "small",
            width: "fill",
            icon: LARK_ICON.close,
            behaviors: cancelBehaviors,
          }),
        ],
      },
    ],
  })

  return larkCard({
    widthMode: "fill",
    header: {
      title: workflowName,
      subtitle: isFanout ? "多目标并行扇出确认" : "工作流运行前授权",
      icon: LARK_ICON.approval,
      tone: "warning",
      tags: tags.slice(0, 3),
    },
    summary: `工作流审批 · ${workflowName}`,
    elements,
  })
}

/** 4. Attachment / Media Privacy Grant Card (`media_grant`). */
export async function renderMediaGrantCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const sessionNode = ctx.nodes.get("session")
  const alwaysNode = ctx.nodes.get("always")
  const denyNode = ctx.nodes.get("deny")
  if (!sessionNode || !denyNode) return null

  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const provider = str(dm.provider).trim() || "云端模型"

  const sessionBehaviors = await ctx.callback(sessionNode)
  const alwaysBehaviors = alwaysNode ? await ctx.callback(alwaysNode) : undefined
  const denyBehaviors = await ctx.callback(denyNode)

  const elements: Record<string, unknown>[] = [
    tileRow([
      { label: "当前默认策略", value: "<text_tag color='neutral'>仅发送本地识别文字</text_tag>" },
      { label: "授权生效时机", value: "<text_tag color='blue'>从下一条消息起</text_tag>" },
    ]),
    larkMarkdown(
      `是否允许将本会话中的**图片、语音和文件**发送给「${escapeLarkCardText(provider)}」进行处理？`
    ),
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
              text: "允许 24 小时",
              type: "primary_filled",
              size: "small",
              icon: LARK_ICON.done,
              behaviors: sessionBehaviors,
            }),
          ],
        },
        ...(alwaysBehaviors
          ? [
              {
                tag: "column",
                width: "auto",
                elements: [
                  larkButton({
                    text: "本会话始终允许",
                    type: "default",
                    size: "small",
                    behaviors: alwaysBehaviors,
                  }),
                ],
              },
            ]
          : []),
        {
          tag: "column",
          width: "auto",
          elements: [
            larkButton({
              text: "保持仅本地文字",
              type: "text",
              size: "small",
              behaviors: denyBehaviors,
            }),
          ],
        },
      ],
    },
  ]

  return larkCard({
    widthMode: "fill",
    header: {
      title: "图片与文件外发授权",
      subtitle: `目标模型：${provider}`,
      icon: LARK_ICON.safe,
      tone: "warning",
      tags: [
        { text: "隐私授权", tone: "warning" },
        { text: "仅本地文字", tone: "neutral" },
      ],
    },
    summary: `图片与文件授权 · ${provider}`,
    elements,
  })
}

const MAX_HELP_QUICK_COMMANDS = 16
const MAX_HELP_SKILL_PILLS = 12

/** 5. Welcome & Help Onboarding Card (`help_surface`). */
export async function renderHelpOnboardingCard(
  ctx: StructuredLarkCardContext
): Promise<Record<string, unknown> | null> {
  const dm = isRecord(ctx.surface.dataModel) ? ctx.surface.dataModel : {}
  const mode = str(dm.mode) === "welcome" ? "welcome" : "help"
  const displayName = str(dm.displayName).trim() || "Cognia"
  const title =
    str(ctx.surface.title).trim() || (mode === "welcome" ? "开始一个新任务" : "使用帮助")
  const intro = str(dm.intro).trim() || str(ctx.nodes.get("intro")?.raw.text).trim()
  const skillFamilies = Array.isArray(dm.skillFamilies)
    ? dm.skillFamilies.filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    : []
  const totalQuickCommands =
    typeof dm.quickCommandCount === "number" && dm.quickCommandCount >= 0 ? dm.quickCommandCount : 0
  const atBody = str(ctx.nodes.get("atBody")?.raw.text).trim()
  const behaviourBody = str(ctx.nodes.get("behaviourBody")?.raw.text).trim()
  const behaviourMode = str(dm.behaviour)

  const elements: Record<string, unknown>[] = []
  if (intro) {
    elements.push(larkMarkdown(escapeLarkCardText(intro)))
  }

  // Quick-command button deck preserving exact `help_quick_command` bindings
  const qcCols: Record<string, unknown>[] = []
  for (let i = 0; i < MAX_HELP_QUICK_COMMANDS; i++) {
    const btnNode = ctx.nodes.get(`qc_${i}`)
    if (!btnNode || btnNode.component !== "Button") break
    const behaviors = await ctx.callback(btnNode)
    qcCols.push({
      tag: "column",
      width: "auto",
      elements: [
        larkButton({
          text: clampLabel(str(btnNode.raw.text), "执行"),
          type: i === 0 ? "primary_filled" : "default",
          size: "small",
          behaviors,
        }),
      ],
    })
  }
  const hiddenQuickCommands = Math.max(0, totalQuickCommands - qcCols.length)

  const qcNoneText = str(ctx.nodes.get("qcNone")?.raw.text).trim()
  if (qcCols.length > 0) {
    elements.push({
      tag: "column_set",
      background_style: "grey-50",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          padding: "10px 12px",
          vertical_spacing: "6px",
          elements: [
            larkNote("快捷指令 · 点击直接执行"),
            {
              tag: "column_set",
              flex_mode: "flow",
              horizontal_spacing: "6px",
              columns: qcCols,
            },
            ...(hiddenQuickCommands > 0
              ? [larkNote(`另有 ${hiddenQuickCommands} 项快捷指令，发送 /commands 查看全部`)]
              : []),
          ],
        },
      ],
    })
  } else if (qcNoneText) {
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
            larkNote("常用指令"),
            larkMarkdown(escapeLarkCardText(qcNoneText), {
              text_size: "notation",
            }),
          ],
        },
      ],
    })
  }

  if (skillFamilies.length > 0) {
    const visibleSkills = skillFamilies.slice(0, MAX_HELP_SKILL_PILLS)
    const extraSkills = skillFamilies.length - visibleSkills.length
    const pills = [
      ...visibleSkills.map((fam) => `<text_tag color='blue'>${escapeLarkCardText(fam)}</text_tag>`),
      ...(extraSkills > 0 ? [`<text_tag color='neutral'>+${extraSkills}</text_tag>`] : []),
    ].join(" ")
    elements.push({
      tag: "column_set",
      background_style: "grey-50",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          padding: "8px 12px",
          vertical_spacing: "4px",
          elements: [larkNote("已启用内置技能"), larkMarkdown(pills, { text_size: "notation" })],
        },
      ],
    })
  }

  if (behaviourBody) {
    elements.push(
      larkCallout(
        escapeLarkCardText(behaviourBody),
        behaviourMode === "draft" || behaviourMode === "silent" ? "warning" : "info",
        LARK_ICON.info
      )
    )
  }

  if (atBody) {
    if (elements.length > 0) {
      elements.push({ tag: "hr", margin: "2px 0 0 0" })
    }
    elements.push(larkNote(escapeLarkCardText(atBody)))
  }

  return larkCard({
    widthMode: "fill",
    header: {
      title,
      subtitle:
        mode === "welcome" ? `${displayName} · 智能协作助手` : `${displayName} · 能力与指令入口`,
      icon: LARK_ICON.bot,
      tone: "info",
      tags: [
        { text: mode === "welcome" ? "快速上手" : "帮助手册", tone: "info" },
        ...(behaviourMode === "draft" ? [{ text: "审批模式", tone: "warning" as const }] : []),
      ],
    },
    summary: title,
    elements: elements.length > 0 ? elements : [larkMarkdown("—")],
  })
}
