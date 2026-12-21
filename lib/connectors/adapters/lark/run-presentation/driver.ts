/**
 * Lark (Feishu) run-presentation driver for execution runs.
 * Renders run snapshots, activity timelines, workflow DAG images, interrupt
 * controls, and chain-of-thought updates as interactive Lark cards while
 * enforcing PII checks before outbound card delivery.
 */
import { LARK_RATE_LIMIT_CODES } from "@cognia/feishu-protocol"
import {
  DEFAULT_LARK_CARD_PRESENTATION,
  normalizeLarkCardPresentation,
  larkCardBodyStyle,
  larkCardHeaderTheme,
  larkCardConfigStyle,
  larkCardHeaderExtras,
  larkCardMarkdownStyle,
  larkCardPanelStyle,
  type LarkCardPresentation,
} from "@/lib/connectors/adapters/lark/card-presentation"
import type { MessageSegment } from "@cognia/plugin-contract/types/connectors/segment"
import { privateThreadReplyAnchor } from "@/lib/connectors/adapters/lark/private-threads"
import { buildRunDetailsUrl } from "../entry/deep-links"
import {
  squadReviewKindForInterrupt,
  type ExecutionRunInterrupt,
  type RunControlAction,
  type RunPresentationDriver,
  type RunPresentationRef,
  type RunPresentationTarget,
  type RunProjectionSnapshot,
} from "@cognia/plugin-contract/types/execution/run"
import type { ConversationDeliveryTarget } from "@cognia/plugin-contract/types/connectors/event"
import {
  runActivitiesForPresentation,
  runMilestonesForPresentation,
  runTitleForPresentation,
} from "@/lib/connectors/activity/activity-to-a2ui"
import { resolveActivityI18n } from "@/lib/connectors/activity/i18n"
import { sanitizeActivityLabel, safeStableActivityId } from "@/lib/execution/run-activity"
import {
  buildFollowUpItems,
  RUN_ACTION_LABEL_EN,
  RUN_ACTION_LABEL_ZH,
} from "@/lib/connectors/run-presentation/follow-up-items"
import { formatLarkRunTimeline, larkActivityCount } from "./timeline"
import {
  computeWorkflowLayers,
  renderWorkflowDagPngDataUrl,
  type WorkflowGraph,
} from "./workflow-dag-image"
import {
  createLarkCotClient,
  createLarkCotProjectionState,
  isLarkCotKnownUnsupported,
  isLarkCotProjectionState,
  isLarkCotUnsupportedError,
  projectLarkCotEvents,
  rememberLarkCotUnsupported,
} from "./cot"
import type { LarkCotProjectionState } from "./cot"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import {
  LARK_ICON,
  escapeLarkCardText,
  larkButton,
  larkButtonRow,
  larkCallout,
  larkCardHeader,
  larkCircularProgressChart,
  larkCollapsiblePanel,
  larkDurationBarChart,
  larkGreyText,
  larkInteractiveContainer,
  larkLinearProgressChart,
  larkLocalDateTimePair,
  larkMarkdown,
  larkNote,
  larkSidebarUrl,
  larkStatusTag,
  larkToneTemplate,
  type LarkCardTone,
  type LarkIcon,
} from "@/lib/connectors/adapters/lark/card-kit"

type LarkMethod = "POST" | "PUT" | "PATCH" | "DELETE"
export type LarkRunRequest = (method: LarkMethod, path: string, body: unknown) => Promise<unknown>

const CARD_LIMIT_BYTES = 30_000
const CARD_CREATED_AT_KEY = "cardCreatedAt"
const SUMMARY_ELEMENT_ID = "run_summary"
const STATUS_ELEMENT_ID = "run_status"
const ACTIONS_ELEMENT_ID = "run_actions"
const CARD_LAYOUT_VERSION = 7
const MAX_MUTATION_ATTEMPTS = 3
const MUTATION_SAFETY_VERSION = 1

interface PendingCardMutation {
  safetyVersion: typeof MUTATION_SAFETY_VERSION
  sequence: number
  uuid: string
  operation:
    | "stream_summary"
    | "update_summary"
    | "update_status"
    | "update_actions"
    | "replace_card"
    | "batch_update"
  method: "PUT" | "POST"
  path: string
  body: Record<string, unknown>
}

interface PendingCardCreate {
  uuid: string
  target: RunPresentationTarget
  createdAt: number
}

interface PendingCardReplacement {
  uuid: string
  cardId?: string
  cardCreatedAt?: number
  generation: number
  target: RunPresentationTarget
  createdAt: number
}

interface LarkCardState {
  cardId: string
  lastAcknowledgedSequence: number
  cardCreatedAt: number
  elementIds: { summary: string; actions: string }
  target: RunPresentationTarget
  pendingMutation?: PendingCardMutation
  hasActions: boolean
  hasSteerForm: boolean
  presentedSteerRevision?: number
}

function isSafePendingMutation(
  value: unknown,
  cardId: string,
  elementIds: LarkCardState["elementIds"]
): value is PendingCardMutation {
  if (!value || typeof value !== "object") return false
  const mutation = value as Partial<PendingCardMutation>
  const expectedPath =
    mutation.operation === "batch_update"
      ? `/cardkit/v1/cards/${cardId}/batch_update`
      : mutation.operation === "stream_summary"
        ? `/cardkit/v1/cards/${cardId}/elements/${elementIds.summary}/content`
        : mutation.operation === "update_summary"
          ? `/cardkit/v1/cards/${cardId}/elements/${elementIds.summary}`
          : mutation.operation === "update_actions"
            ? `/cardkit/v1/cards/${cardId}/elements/${elementIds.actions}`
            : mutation.operation === "update_status"
              ? `/cardkit/v1/cards/${cardId}/elements/${STATUS_ELEMENT_ID}`
              : mutation.operation === "replace_card"
                ? `/cardkit/v1/cards/${cardId}`
                : undefined
  return (
    mutation.safetyVersion === MUTATION_SAFETY_VERSION &&
    Number.isSafeInteger(mutation.sequence) &&
    typeof mutation.uuid === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/i.test(mutation.uuid) &&
    mutation.method === (mutation.operation === "batch_update" ? "POST" : "PUT") &&
    mutation.path === expectedPath &&
    !!mutation.body &&
    typeof mutation.body === "object" &&
    hasNoLeakingPiiDeep(mutation.body)
  )
}

/**
 * The COT projection persisted under `ref.opaqueState.cot`: either an active
 * handle + diff state, or the reason the feature is off for this run.
 */
type LarkCotOpaqueState =
  | { status: "active"; cotId: string; messageId: string; projection: LarkCotProjectionState }
  | { status: "disabled"; reason: string }

/**
 * Read `ref.opaqueState.cot` the same defensive way `state()` reads
 * `pendingMutation`: a malformed persisted shape is treated as disabled with
 * reason `invalid_state` rather than trusted for a diff or re-probe.
 * `undefined` means COT was never attempted — distinct from disabled.
 */
function cotOpaqueState(ref: RunPresentationRef | undefined): LarkCotOpaqueState | undefined {
  const raw = ref?.opaqueState?.cot
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "object") return { status: "disabled", reason: "invalid_state" }
  const cot = raw as Record<string, unknown>
  if (cot.status === "disabled" && typeof cot.reason === "string") {
    return { status: "disabled", reason: cot.reason }
  }
  if (
    cot.status === "active" &&
    typeof cot.cotId === "string" &&
    typeof cot.messageId === "string" &&
    isLarkCotProjectionState(cot.projection)
  ) {
    return {
      status: "active",
      cotId: cot.cotId,
      messageId: cot.messageId,
      projection: cot.projection,
    }
  }
  return { status: "disabled", reason: "invalid_state" }
}

import type { FollowUpControlItem } from "@/lib/connectors/follow-up-control"

interface FollowUpControlState {
  platformMessageId: string
  runId: string
  revision: number
  createdAt: number
  expiresAt: number
  items: FollowUpControlItem[]
}

export interface LarkRunPresentationDriverOptions {
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  statusReactions?: boolean
  webEntryBaseUrl?: string | null
  /**
   * Write the run's process timeline to a native COT message
   * (`im/v1/message_cot`) created right before the card. On by default; any
   * COT failure degrades to the card-only presentation without failing the
   * run. Pass `false` to disable the feature entirely.
   */
  cot?: boolean
  /**
   * Push external P2P follow-up suggestion pills below the card via
   * `/im/v1/messages/{id}/push_follow_up`. Off by default because Card 2.0
   * already renders native interactive controls inside the card and Feishu
   * never clears pushed pills on completion. Persisted `followUpControl` text
   * matching always stays active regardless of this switch.
   */
  followUpBubbles?: boolean
  /** Upload a PNG data URL to Feishu `/im/v1/images` and return its `image_key`. */
  uploadImage?: (dataUrl: string) => Promise<string | undefined>
  /** Render a workflow DAG graph to a PNG data URL (defaults to browser canvas rasterizer). */
  renderWorkflowDagImage?: (graph: WorkflowGraph, locale?: string) => Promise<string | undefined>
  presentation?: Partial<LarkCardPresentation>
}

// Shared with the generic fallback path, which registers the same verbs so
// run control is not a one-platform feature.
const ACTION_LABEL_EN = RUN_ACTION_LABEL_EN
const ACTION_LABEL_ZH = RUN_ACTION_LABEL_ZH

function clamp(value: string | undefined, max: number): string | undefined {
  if (!value || value.length <= max) return value
  return `${value.slice(0, max - 14)}… (truncated)`
}

/** Build a compact deterministic UUID whose entropy includes the entire input. */
function deterministicUuid(input: string): string {
  const hash = (seed: number): string => {
    let value = seed >>> 0
    for (let index = 0; index < input.length; index += 1) {
      value ^= input.charCodeAt(index)
      value = Math.imul(value, 0x01000193)
      value ^= value >>> 13
    }
    return (value >>> 0).toString(16).padStart(8, "0")
  }
  const hex = [0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35].map(hash).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

const NODE_SURFACE_STYLE: Record<
  "running" | "completed" | "failed" | "blocked" | "pending" | "skipped",
  { background: string; border: string; tableColor: string }
> = {
  completed: { background: "green-50", border: "green", tableColor: "green" },
  running: { background: "blue-50", border: "blue", tableColor: "turquoise" },
  failed: { background: "red-50", border: "red", tableColor: "red" },
  blocked: { background: "orange-50", border: "orange", tableColor: "orange" },
  pending: { background: "grey-50", border: "grey", tableColor: "neutral" },
  skipped: { background: "grey-50", border: "grey", tableColor: "neutral" },
}

function formatNodeElapsed(
  startedAt: number | undefined,
  completedAt: number | undefined,
  i18n: ReturnType<typeof resolveActivityI18n>
): string | undefined {
  return startedAt !== undefined &&
    completedAt !== undefined &&
    Number.isFinite(startedAt) &&
    Number.isFinite(completedAt) &&
    completedAt >= startedAt
    ? i18n.elapsed(Math.round((completedAt - startedAt) / 100) / 10)
    : undefined
}

export type WorkflowCardViewMode = "dag" | "pipeline" | "duration"

export interface WorkflowCardDisplayOptions {
  dagImageKey?: string
  viewMode?: WorkflowCardViewMode
  viewStep?: number
}

interface WorkflowDagImageCache {
  signature: string
  imageKey: string
}

function workflowDagImageState(
  ref: RunPresentationRef | undefined
): WorkflowDagImageCache | undefined {
  const raw = ref?.opaqueState?.workflowDagImage
  if (!raw || typeof raw !== "object") return undefined
  const entry = raw as Partial<WorkflowDagImageCache>
  return typeof entry.signature === "string" && typeof entry.imageKey === "string"
    ? { signature: entry.signature, imageKey: entry.imageKey }
    : undefined
}

function resolveWorkflowViewMode(
  ref: RunPresentationRef | undefined,
  dagImageKey: string | undefined
): WorkflowCardViewMode {
  const saved = ref?.opaqueState?.workflowView
  if (saved === "pipeline") return "pipeline"
  if (saved === "duration") return "duration"
  if (saved === "dag" && dagImageKey) return "dag"
  return dagImageKey ? "dag" : "pipeline"
}

/**
 * Flagship Card 2.0 workflow presentation with in-card view switching:
 * - When a rendered DAG topology image (`dagImageKey`) is available, shows a
 *   segmented view switcher (`DAG 拓扑图` ⇄ `阶段流水线` / `节点表格`) right
 *   under the VChart progress hero, defaulting to the clickable zoomable DAG
 *   image + active focus node banner.
 * - Pipeline/list view renders topological `interactive_container` stage cards
 *   (≤ 8 nodes & width ≤ 3) or a VChart `linearProgress` + native paginated
 *   Card 2.0 `table` for larger workflows.
 */
function workflowElements(
  snapshot: RunProjectionSnapshot,
  detailsUrl?: string,
  workflowDisplay: WorkflowCardDisplayOptions = {}
): Record<string, unknown>[] {
  const graph = snapshot.workflowGraph
  if (!graph?.nodes.length) return []
  const safeRunId = safeStableActivityId(snapshot.runId)
  const i18n = resolveActivityI18n(snapshot.locale)
  const zh = snapshot.locale?.toLowerCase().startsWith("zh") === true
  const nodes = graph.nodes.slice(0, 16)
  const index = new Map(nodes.map((node, i) => [node.id, i + 1]))
  const edges = graph.edges.filter((edge) => index.has(edge.source) && index.has(edge.target))
  const layers = computeWorkflowLayers(nodes, edges)
  const parents = new Map<string, number[]>()
  const children = new Map<string, number[]>()
  for (const edge of edges) {
    const s = index.get(edge.source)!
    const t = index.get(edge.target)!
    parents.set(edge.target, [...(parents.get(edge.target) ?? []), s])
    children.set(edge.source, [...(children.get(edge.source) ?? []), t])
  }

  const completed = nodes.filter((node) => node.status === "completed").length
  const total = Math.max(1, nodes.length)
  const ratio = completed / total
  const activeNode = nodes.find((node) => node.status === "in_progress" || node.status === "failed")
  const maxLayerWidth = layers.reduce((max, layer) => Math.max(max, layer.length), 0)
  const usePipelineCards = nodes.length <= 8 && maxLayerWidth <= 3
  const openBehavior = detailsUrl
    ? [{ type: "open_url", default_url: larkSidebarUrl(detailsUrl) }]
    : undefined

  const dagImageKey = workflowDisplay.dagImageKey
  const effectiveView: WorkflowCardViewMode =
    workflowDisplay.viewMode === "duration"
      ? "duration"
      : workflowDisplay.viewMode === "pipeline"
        ? "pipeline"
        : dagImageKey
          ? "dag"
          : "pipeline"

  const focusLine = activeNode
    ? `${zh ? "当前焦点：" : "Active: "}**${escapeLarkCardText(sanitizeActivityLabel(activeNode.title, i18n.milestoneStatus(activeNode.status)))}**`
    : completed === nodes.length
      ? zh
        ? "全部节点已执行完成"
        : "All workflow nodes completed"
      : zh
        ? "等待下一阶段触发"
        : "Waiting for next stage"

  const rows: Record<string, unknown>[] = []
  if (effectiveView === "dag" || effectiveView === "duration" || usePipelineCards) {
    rows.push({
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "12px",
      columns: [
        {
          tag: "column",
          width: "92px",
          vertical_align: "center",
          elements: [larkCircularProgressChart(ratio, i18n.workflowOverview, 84)],
        },
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "center",
          vertical_spacing: "4px",
          elements: [
            larkMarkdown(
              `**${escapeLarkCardText(i18n.workflowOverview)}** ${larkGreyText(`· ${completed}/${nodes.length}`)}`
            ),
            larkMarkdown(focusLine, { text_size: "notation" }),
          ],
        },
      ],
    })
  }

  const timedNodes = nodes
    .map((node) => {
      const end =
        node.completedAt !== undefined && Number.isFinite(node.completedAt)
          ? node.completedAt
          : node.status === "in_progress"
            ? snapshot.updatedAt
            : undefined
      const sec =
        node.startedAt !== undefined &&
        end !== undefined &&
        Number.isFinite(node.startedAt) &&
        end >= node.startedAt
          ? Math.max(0.1, Math.round((end - node.startedAt) / 100) / 10)
          : undefined
      return sec !== undefined
        ? {
            name: `#${index.get(node.id)} ${sanitizeActivityLabel(node.title, i18n.milestoneStatus(node.status))}`,
            seconds: sec,
            status: node.status === "in_progress" ? "running" : node.status,
          }
        : undefined
    })
    .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry))
    .sort((a, b) => b.seconds - a.seconds)

  // Segmented in-card view switcher (DAG image <-> pipeline/table <-> duration breakdown).
  if (dagImageKey || timedNodes.length >= 2) {
    const altViewLabel = usePipelineCards
      ? zh
        ? "阶段流水线"
        : "Stages"
      : zh
        ? "节点表格"
        : "Table"
    const viewButton = (mode: WorkflowCardViewMode, label: string, icon: LarkIcon) =>
      larkButton({
        text: label,
        type: effectiveView === mode ? "primary_filled" : "default",
        size: "small",
        icon,
        behaviors: [
          {
            type: "callback",
            value: {
              actionId: `run:${safeRunId}:workflow_view:${mode}:${snapshot.revision}:${workflowDisplay.viewStep ?? 0}`,
              surfaceId: `execution-run:${safeRunId}`,
              componentId: `run-workflow-view-${mode}`,
              action: "workflow_view",
              workflowView: mode,
              runId: safeRunId,
              revision: snapshot.revision,
            },
          },
        ],
      })
    rows.push({
      tag: "column_set",
      flex_mode: "none",
      horizontal_spacing: "6px",
      columns: [
        ...(dagImageKey
          ? [
              {
                tag: "column",
                width: "auto",
                vertical_align: "center",
                elements: [viewButton("dag", zh ? "DAG 拓扑图" : "DAG View", LARK_ICON.switch)],
              },
            ]
          : []),
        {
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: [viewButton("pipeline", altViewLabel, LARK_ICON.list)],
        },
        ...(timedNodes.length >= 1
          ? [
              {
                tag: "column",
                width: "auto",
                vertical_align: "center",
                elements: [
                  viewButton("duration", zh ? "耗时占比" : "Durations", LARK_ICON.history),
                ],
              },
            ]
          : []),
      ],
    })
  }

  if (effectiveView === "duration") {
    if (timedNodes.length > 0) {
      const slowest = timedNodes[0]!
      const totalSec = timedNodes.reduce((sum, item) => sum + item.seconds, 0)
      const pct = totalSec > 0 ? Math.round((slowest.seconds / totalSec) * 100) : 100
      rows.push(
        larkDurationBarChart(timedNodes, Math.min(220, 76 + timedNodes.length * 26)),
        larkNote(
          escapeLarkCardText(
            zh
              ? `当前最慢节点：${slowest.name}（${slowest.seconds}s · 占已统计耗时 ${pct}%）`
              : `Slowest node: ${slowest.name} (${slowest.seconds}s · ${pct}% of recorded time)`
          )
        )
      )
    } else {
      rows.push(
        larkNote(
          escapeLarkCardText(
            zh ? "暂无可统计的节点耗时，执行后自动汇总。" : "No node durations recorded yet."
          )
        )
      )
    }
    return rows
  }

  if (effectiveView === "dag" && dagImageKey) {
    rows.push({
      tag: "img",
      img_key: dagImageKey,
      mode: "fit_horizontal",
      preview: true,
      corner_radius: "8px",
      alt: {
        tag: "plain_text",
        content: zh
          ? `工作流 DAG 拓扑图（已完成 ${completed}/${nodes.length}）`
          : `Workflow DAG (${completed}/${nodes.length} completed)`,
      },
    })
    if (activeNode) {
      const status = activeNode.status === "in_progress" ? "running" : activeNode.status
      const style = NODE_SURFACE_STYLE[status] ?? NODE_SURFACE_STYLE.pending
      const num = index.get(activeNode.id)!
      const nodeTitle = sanitizeActivityLabel(
        activeNode.title,
        i18n.milestoneStatus(activeNode.status)
      )
      const up = parents.get(activeNode.id)
      const down = children.get(activeNode.id)
      const relParts = [
        `#${num}`,
        up?.length ? `${zh ? "上游" : "From"} ${up.map((n) => `#${n}`).join("/")}` : undefined,
        down?.length ? `${zh ? "下游" : "To"} ${down.map((n) => `#${n}`).join("/")}` : undefined,
      ].filter(Boolean)
      rows.push(
        larkInteractiveContainer({
          backgroundStyle: style.background,
          borderColor: style.border,
          hasBorder: true,
          cornerRadius: "8px",
          padding: "8px 10px 8px 10px",
          verticalSpacing: "2px",
          behaviors: openBehavior,
          elements: [
            larkMarkdown(
              `${larkStatusTag(status, i18n.activityStatus(status))} **${escapeLarkCardText(nodeTitle)}** ${larkGreyText(`· ${relParts.join(" · ")}`)}`,
              { text_size: "notation" }
            ),
          ],
        })
      )
    }
    rows.push(
      larkNote(
        escapeLarkCardText(
          zh
            ? "点击拓扑图可原生放大查看 · 点击上方切换「阶段流水线 / 节点表格」"
            : "Tap the DAG image to zoom · Switch views above for per-node details"
        )
      )
    )
    if (graph.nodes.length > 16 || edges.length > 24)
      rows.push(larkMarkdown(larkGreyText(i18n.workflowPartial), { text_size: "notation" }))
    return rows
  }

  if (usePipelineCards) {
    layers.forEach((layer, layerIndex) => {
      const doneInLayer = layer.filter((node) => node.status === "completed").length
      const stageLabel = zh
        ? `阶段 ${layerIndex + 1}${layer.length > 1 ? ` · 并行 ${layer.length} 项` : ""}（${doneInLayer}/${layer.length}）`
        : `Stage ${layerIndex + 1}${layer.length > 1 ? ` · ${layer.length} parallel` : ""} (${doneInLayer}/${layer.length})`
      rows.push(larkNote(escapeLarkCardText(stageLabel)))
      rows.push({
        tag: "column_set",
        flex_mode: layer.length === 2 ? "bisect" : layer.length === 3 ? "trisect" : "none",
        horizontal_spacing: "8px",
        columns: layer.map((node) => {
          const status = node.status === "in_progress" ? "running" : node.status
          const style = NODE_SURFACE_STYLE[status] ?? NODE_SURFACE_STYLE.pending
          const num = index.get(node.id)!
          const title = sanitizeActivityLabel(node.title, i18n.milestoneStatus(node.status))
          const elapsed = formatNodeElapsed(node.startedAt, node.completedAt, i18n)
          const up = parents.get(node.id)
          const down = children.get(node.id)
          const tipParts = [
            `#${num} ${title}`,
            up?.length
              ? `${zh ? "上游" : "From"}: ${up.map((n) => `#${n}`).join(", ")}`
              : undefined,
            down?.length
              ? `${zh ? "下游" : "To"}: ${down.map((n) => `#${n}`).join(", ")}`
              : undefined,
          ].filter(Boolean)
          return {
            tag: "column",
            width: "weighted",
            weight: 1,
            elements: [
              larkInteractiveContainer({
                backgroundStyle: style.background,
                borderColor: style.border,
                hasBorder: true,
                cornerRadius: "8px",
                padding: "8px 10px 8px 10px",
                verticalSpacing: "2px",
                hoverTips: tipParts.join(" · ").replace(/<at\b/gi, "<\u200Bat"),
                behaviors: openBehavior,
                elements: [
                  larkMarkdown(
                    `${larkStatusTag(status, i18n.activityStatus(status))} **${escapeLarkCardText(title)}**`,
                    { text_size: "notation" }
                  ),
                  larkNote(escapeLarkCardText([`#${num}`, elapsed].filter(Boolean).join(" · "))),
                ],
              }),
            ],
          }
        }),
      })
    })
  } else {
    rows.push(
      larkMarkdown(
        `**${escapeLarkCardText(i18n.workflowOverview)}** ${larkGreyText(`· ${completed}/${nodes.length}`)}`
      ),
      larkLinearProgressChart(ratio, `${completed}/${nodes.length}`, 52),
      {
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
          { name: "stage", display_name: zh ? "阶段" : "Stage", data_type: "text", width: "auto" },
          { name: "title", display_name: zh ? "节点" : "Node", data_type: "text", width: "auto" },
          {
            name: "status",
            display_name: zh ? "状态" : "Status",
            data_type: "options",
            width: "auto",
          },
          {
            name: "elapsed",
            display_name: zh ? "耗时" : "Time",
            data_type: "text",
            width: "auto",
            horizontal_align: "right",
          },
        ],
        rows: layers.flatMap((layer, layerIndex) =>
          layer.map((node) => {
            const status = node.status === "in_progress" ? "running" : node.status
            const style = NODE_SURFACE_STYLE[status] ?? NODE_SURFACE_STYLE.pending
            return {
              stage: `S${layerIndex + 1}`,
              title: `${index.get(node.id)}. ${sanitizeActivityLabel(node.title, i18n.milestoneStatus(node.status)).replace(/<at\b/gi, "<\u200Bat")}`,
              status: [{ text: i18n.activityStatus(status), color: style.tableColor }],
              elapsed: formatNodeElapsed(node.startedAt, node.completedAt, i18n) ?? "—",
            }
          })
        ),
      }
    )
  }

  if (edges.length > 0) {
    rows.push(
      larkMarkdown(
        larkGreyText(
          i18n.workflowDependencies(
            edges
              .slice(0, 24)
              .map((edge) => `${index.get(edge.source)} → ${index.get(edge.target)}`)
              .join(" · ")
          )
        ),
        { text_size: "notation" }
      )
    )
  }
  if (graph.nodes.length > 16 || edges.length > 24)
    rows.push(larkMarkdown(larkGreyText(i18n.workflowPartial), { text_size: "notation" }))
  return rows
}

function graphSignature(snapshot: RunProjectionSnapshot): string {
  const graph = snapshot.workflowGraph
  return graph
    ? JSON.stringify([
        graph.workflowId,
        graph.sourceRunId,
        graph.nodes.map(({ id, title, status }) => [id, title, status]),
        graph.edges,
      ])
    : ""
}

/** What a run's state looks like in the header: tone and icon. */
function runStatusLook(status: RunProjectionSnapshot["status"]): {
  tone: LarkCardTone
  icon: LarkIcon
} {
  if (status === "completed") return { tone: "success", icon: LARK_ICON.success }
  if (status === "failed") return { tone: "danger", icon: LARK_ICON.error }
  if (status === "cancelled") return { tone: "neutral", icon: LARK_ICON.stop }
  if (status === "paused") return { tone: "warning", icon: LARK_ICON.pause }
  if (status === "recovery_required") return { tone: "warning", icon: LARK_ICON.refresh }
  if (status === "waiting") return { tone: "warning", icon: LARK_ICON.approval }
  return { tone: "info", icon: LARK_ICON.waiting }
}

/**
 * Each control's button: the decision it asks for is filled; ambient controls
 * (`pause`, `stop`, `open_details`) stay lightweight text buttons so active
 * run cards never look like heavy forms.
 */
const ACTION_LOOK: Record<RunControlAction, { type: string; icon: LarkIcon }> = {
  approve: { type: "primary_filled", icon: LARK_ICON.done },
  deny: { type: "danger", icon: LARK_ICON.close },
  stop: { type: "danger_text", icon: LARK_ICON.stop },
  pause: { type: "text", icon: LARK_ICON.pause },
  resume: { type: "primary_filled", icon: LARK_ICON.resume },
  retry: { type: "primary_filled", icon: LARK_ICON.refresh },
  steer: { type: "primary_filled", icon: LARK_ICON.edit },
  open_details: { type: "text", icon: LARK_ICON.link },
}

function requiresAppSquadReview(snapshot: RunProjectionSnapshot): boolean {
  const kind = snapshot.pendingInterrupt?.type
    ? squadReviewKindForInterrupt(snapshot.pendingInterrupt.type as ExecutionRunInterrupt["type"])
    : undefined
  return kind === "budget_extension" || kind === "team_recovery"
}

function resolveDetailsUrl(
  snapshot: RunProjectionSnapshot,
  webBase?: string | null
): string | undefined {
  const safeRunId = safeStableActivityId(snapshot.runId)
  const runUrl = buildRunDetailsUrl(safeRunId, webBase) ?? undefined
  return runUrl && snapshot.workflowGraph
    ? (() => {
        const url = new URL(runUrl)
        url.pathname = url.pathname.replace(/agent-runs$/, "workflows/run")
        url.search = ""
        url.searchParams.set("id", snapshot.workflowGraph.workflowId)
        url.searchParams.set("runId", snapshot.workflowGraph.sourceRunId)
        return url.href
      })()
    : runUrl
}

/**
 * Interrupt types that post their own standalone HITL card in the conversation.
 * Suppress duplicate approve/deny buttons on the run card so the user sees one
 * clear approval surface instead of two competing button bars.
 */
function hasDedicatedApprovalCard(snapshot: RunProjectionSnapshot): boolean {
  const type = snapshot.pendingInterrupt?.type
  return type === "tool_approval" || type === "plan_approval" || type === "ask_user"
}

function hasRenderedCardActions(snapshot: RunProjectionSnapshot, webBase?: string | null): boolean {
  const detailsUrl = resolveDetailsUrl(snapshot, webBase)
  const needsAppReview = requiresAppSquadReview(snapshot)
  const dedicatedCard = hasDedicatedApprovalCard(snapshot)
  const remaining = snapshot.allowedActions.filter(
    (action) =>
      action !== "steer" &&
      (action !== "open_details" || Boolean(detailsUrl)) &&
      !(needsAppReview && action === "approve") &&
      !(dedicatedCard && (action === "approve" || action === "deny"))
  )
  return remaining.length > 0 || (needsAppReview && Boolean(detailsUrl))
}

/** Render per-worker borderless collapsible panels for Squad / subagent steps. */
function subagentPanelElements(snapshot: RunProjectionSnapshot): Record<string, unknown>[] {
  const allSteps = [...snapshot.activeSteps, ...snapshot.recentSteps]
  const workers = allSteps.filter(
    (step) => step.id.startsWith("worker:") || step.id.startsWith("subagent:")
  )
  if (workers.length === 0) return []
  const i18n = resolveActivityI18n(snapshot.locale)
  const zh = snapshot.locale?.toLowerCase().startsWith("zh") === true
  const seen = new Set<string>()
  const panels: Record<string, unknown>[] = []
  for (const worker of workers) {
    if (seen.has(worker.id) || panels.length >= 4) continue
    seen.add(worker.id)
    const status = worker.status === "in_progress" ? "running" : worker.status
    const label = sanitizeActivityLabel(worker.title, zh ? "子代理任务" : "Worker")
    const elapsed = formatNodeElapsed(worker.startedAt, worker.completedAt, i18n)
    const statusText = i18n.activityStatus(status)
    panels.push(
      larkCollapsiblePanel({
        title: `${label} · ${statusText}${elapsed ? ` (${elapsed})` : ""}`,
        borderless: true,
        backgroundColor: "grey-50",
        expanded: status === "running" || status === "failed",
        elements: [
          larkMarkdown(
            `${larkStatusTag(status, statusText)} **${escapeLarkCardText(label)}**${elapsed ? ` ${larkGreyText(`· ${elapsed}`)}` : ""}`,
            { text_size: "notation" }
          ),
        ],
      })
    )
  }
  return panels
}

/** Render structured artifact tiles instead of plain unstyled filenames. */
function artifactElements(
  snapshot: RunProjectionSnapshot,
  presentation: LarkCardPresentation
): Record<string, unknown>[] {
  if (!presentation.showArtifacts || snapshot.artifacts.length === 0) return []
  const i18n = resolveActivityI18n(snapshot.locale)
  const zh = snapshot.locale?.toLowerCase().startsWith("zh") === true
  const visible = snapshot.artifacts.slice(0, 5)
  const extra = snapshot.artifacts.length - visible.length
  return [
    {
      tag: "div",
      icon: { tag: "standard_icon", token: LARK_ICON.folder, color: "grey" },
      text: {
        tag: "plain_text",
        content: `${i18n.artifactsLabel} · ${snapshot.artifacts.length}`,
        text_size: "notation",
        text_color: "grey",
      },
    },
    ...visible.map((artifact) => {
      const name = escapeLarkCardText(sanitizeActivityLabel(artifact.title, i18n.artifactsLabel))
      const isVerification = artifact.kind === "verification"
      const badge = isVerification
        ? artifact.verification?.conclusion === "passed"
          ? larkStatusTag("completed", zh ? "通过" : "Passed")
          : artifact.verification?.conclusion === "failed"
            ? larkStatusTag("failed", zh ? "失败" : "Failed")
            : larkStatusTag("pending", zh ? "待确认" : "Inconclusive")
        : larkGreyText(zh ? "产物" : "Artifact")
      return larkInteractiveContainer({
        backgroundStyle: "grey-50",
        borderColor: "grey",
        hasBorder: true,
        cornerRadius: "8px",
        padding: "6px 10px 6px 10px",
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
                elements: [larkMarkdown(`**${name}**`, { text_size: "notation" })],
              },
              {
                tag: "column",
                width: "auto",
                horizontal_align: "right",
                vertical_align: "center",
                elements: [larkMarkdown(badge, { text_size: "notation" })],
              },
            ],
          },
        ],
      })
    }),
    ...(extra > 0
      ? [larkNote(escapeLarkCardText(zh ? `另有 ${extra} 项产物` : `+${extra} more artifacts`))]
      : []),
  ]
}

function cardJson(
  snapshot: RunProjectionSnapshot,
  streaming: boolean,
  webBase?: string | null,
  cotActive = false,
  presentation: LarkCardPresentation = DEFAULT_LARK_CARD_PRESENTATION,
  workflowDisplay: WorkflowCardDisplayOptions = {}
): Record<string, unknown> {
  const safeRunId = safeStableActivityId(snapshot.runId)
  const zh = snapshot.locale?.toLowerCase().startsWith("zh") === true
  const i18n = resolveActivityI18n(snapshot.locale)
  const statusLabel = i18n.runStatus(snapshot.status)
  const title = presentation.title || runTitleForPresentation(snapshot, i18n)
  const actionLabel = zh ? ACTION_LABEL_ZH : ACTION_LABEL_EN
  const look = runStatusLook(snapshot.status)
  const detailsUrl = resolveDetailsUrl(snapshot, webBase)
  const reviewKind = snapshot.pendingInterrupt?.type
    ? squadReviewKindForInterrupt(snapshot.pendingInterrupt.type as ExecutionRunInterrupt["type"])
    : undefined
  const needsAppReview = reviewKind === "budget_extension" || reviewKind === "team_recovery"
  const dedicatedCard = hasDedicatedApprovalCard(snapshot)
  const rawActions = snapshot.allowedActions.filter(
    (action) =>
      action !== "steer" &&
      (action !== "open_details" || detailsUrl) &&
      !(needsAppReview && action === "approve") &&
      !(dedicatedCard && (action === "approve" || action === "deny"))
  )
  if (needsAppReview && detailsUrl && !rawActions.includes("open_details")) {
    rawActions.push("open_details")
  }
  const canSteer = snapshot.allowedActions.includes("steer")
  const interruptId = snapshot.pendingInterrupt
    ? safeStableActivityId(snapshot.pendingInterrupt.id)
    : undefined
  const baseControlValue = (action: RunControlAction, suffix?: string) => ({
    actionId: suffix
      ? `run:${safeRunId}:${action}:${suffix}:${snapshot.revision}`
      : `run:${safeRunId}:${action}:${snapshot.revision}`,
    surfaceId: `execution-run:${safeRunId}`,
    componentId: suffix ? `run-action-${action}-${suffix}` : `run-action-${action}`,
    action,
    runId: safeRunId,
    revision: snapshot.revision,
    ...(interruptId ? { interruptId } : {}),
  })
  const actions: Record<string, unknown>[] = []
  for (const action of rawActions) {
    if (actions.length >= 5) break
    if (action === "open_details") {
      actions.push(
        larkButton({
          text: snapshot.workflowGraph ? i18n.fullWorkflow : actionLabel.open_details,
          type: ACTION_LOOK.open_details.type as Parameters<typeof larkButton>[0]["type"],
          icon: ACTION_LOOK.open_details.icon,
          behaviors: [{ type: "open_url", default_url: larkSidebarUrl(detailsUrl!) }],
        })
      )
      continue
    }
    // Attach required typed `reviewDecision` payloads for Squad review
    // interrupts that can be expressed on a card; omit bare `approve` above
    // when structured parameters (`extraTokens`, `choice`/`hostRef`) are required.
    if (action === "approve" && reviewKind === "teammate_repair") {
      actions.push(
        larkButton({
          text: zh ? "重新加入" : "Rejoin",
          type: ACTION_LOOK.approve.type as Parameters<typeof larkButton>[0]["type"],
          icon: ACTION_LOOK.approve.icon,
          behaviors: [
            {
              type: "callback",
              value: {
                ...baseControlValue("approve", "rejoin"),
                reviewDecision: { kind: "teammate_repair", action: "rejoin" },
              },
            },
          ],
        })
      )
      if (actions.length < 5) {
        actions.push(
          larkButton({
            text: zh ? "跳过成员" : "Skip Teammate",
            type: "default",
            icon: LARK_ICON.resume,
            behaviors: [
              {
                type: "callback",
                value: {
                  ...baseControlValue("approve", "skip"),
                  reviewDecision: { kind: "teammate_repair", action: "skip" },
                },
              },
            ],
          })
        )
      }
      continue
    }
    if (action === "approve" && reviewKind === "deadlock") {
      actions.push(
        larkButton({
          text: zh ? "重置并继续" : "Reset & Continue",
          type: ACTION_LOOK.approve.type as Parameters<typeof larkButton>[0]["type"],
          icon: ACTION_LOOK.approve.icon,
          behaviors: [
            {
              type: "callback",
              value: {
                ...baseControlValue("approve"),
                reviewDecision: { kind: "deadlock", resetAll: true },
              },
            },
          ],
        })
      )
      continue
    }
    if (action === "approve" && reviewKind === "replan") {
      actions.push(
        larkButton({
          text: actionLabel.approve,
          type: ACTION_LOOK.approve.type as Parameters<typeof larkButton>[0]["type"],
          icon: ACTION_LOOK.approve.icon,
          behaviors: [
            {
              type: "callback",
              value: {
                ...baseControlValue("approve"),
                reviewDecision: { kind: "replan" },
              },
            },
          ],
        })
      )
      continue
    }
    actions.push(
      larkButton({
        text: actionLabel[action],
        type: ACTION_LOOK[action].type as Parameters<typeof larkButton>[0]["type"],
        icon: ACTION_LOOK[action].icon,
        behaviors: [
          {
            type: "callback",
            value: baseControlValue(action),
          },
        ],
      })
    )
  }
  const steerForm = canSteer
    ? {
        tag: "form",
        name: "run_steer_form",
        element_id: "run_steer_form",
        direction: "horizontal",
        horizontal_spacing: "8px",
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
                  {
                    tag: "input",
                    name: "steerMessage",
                    element_id: "run_steer_input",
                    width: "fill",
                    placeholder: {
                      tag: "plain_text",
                      content: zh ? "随时插话调整方向…" : "Type steer instructions…",
                    },
                  },
                ],
              },
              {
                tag: "column",
                width: "auto",
                vertical_align: "center",
                elements: [
                  {
                    tag: "button",
                    name: "run_steer_submit",
                    text: { tag: "plain_text", content: actionLabel.steer },
                    type: ACTION_LOOK.steer.type,
                    size: "small",
                    form_action_type: "submit",
                    behaviors: [
                      {
                        type: "callback",
                        value: {
                          actionId: `run:${safeRunId}:steer:${snapshot.revision}`,
                          surfaceId: `execution-run:${safeRunId}`,
                          componentId: "run-action-steer",
                          action: "steer",
                          runId: safeRunId,
                          revision: snapshot.revision,
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }
    : undefined

  // Auto header tags surface kind, progress/tools, and queued turns at a glance.
  const autoTags: Array<{ text: string; tone?: LarkCardTone }> = []
  autoTags.push({ text: i18n.runKind(snapshot.kind), tone: look.tone })
  if (snapshot.progress.trustworthy && snapshot.progress.total > 0) {
    autoTags.push({
      text: `${snapshot.progress.completed}/${snapshot.progress.total}`,
      tone: "neutral",
    })
  } else if ((snapshot.toolCount ?? 0) > 0) {
    autoTags.push({
      text: i18n.toolSummary(snapshot.toolCount ?? 0, snapshot.failedToolCount ?? 0),
      tone: (snapshot.failedToolCount ?? 0) > 0 ? "danger" : "neutral",
    })
  }
  if (snapshot.connectorQueueDepth && snapshot.connectorQueueDepth > 0) {
    autoTags.push({
      text: zh
        ? `排队 +${snapshot.connectorQueueDepth}`
        : `+${snapshot.connectorQueueDepth} queued`,
      tone: "warning",
    })
  }

  // Prominent semantic callouts for states that need immediate human attention.
  const calloutElements: Record<string, unknown>[] = []
  if (snapshot.status === "recovery_required") {
    calloutElements.push(
      larkCallout(
        `**${escapeLarkCardText(zh ? "主机中断，运行已暂停在安全检查点" : "Run interrupted — paused at a safe checkpoint")}**\n${larkGreyText(
          zh
            ? "点击下方按钮从检查点继续，或放弃本次运行。"
            : "Resume from the last checkpoint or stop this run."
        )}`,
        "warning",
        LARK_ICON.refresh
      )
    )
  } else if (snapshot.status === "paused") {
    calloutElements.push(
      larkCallout(
        `**${escapeLarkCardText(zh ? "执行已暂停" : "Execution paused")}**\n${larkGreyText(
          zh
            ? "已保存当前步骤与上下文，随时可补充指令或继续执行。"
            : "Progress is saved — steer or resume when ready."
        )}`,
        "warning",
        LARK_ICON.pause
      )
    )
  } else if (snapshot.status === "failed") {
    const failedActivity = runActivitiesForPresentation(snapshot).find(
      (activity) => activity.status === "failed" && activity.failureReason
    )
    if (failedActivity?.failureReason) {
      calloutElements.push(
        larkCallout(
          `**${escapeLarkCardText(zh ? "失败原因" : "Failure")}**：${escapeLarkCardText(failedActivity.failureReason)}`,
          "danger",
          LARK_ICON.error
        )
      )
    }
  } else if (snapshot.pendingInterrupt) {
    // Never copy raw `pendingInterrupt.title` onto the shared run card (PII/disclosure
    // boundary): use localized `i18n.actionNeeded` plus the safe expiry timestamp.
    const expiry =
      snapshot.pendingInterrupt.expiresAt && Number.isFinite(snapshot.pendingInterrupt.expiresAt)
        ? ` · ${zh ? "截止" : "Expires"} ${larkLocalDateTimePair(snapshot.pendingInterrupt.expiresAt)}`
        : ""
    calloutElements.push(
      larkCallout(
        dedicatedCard
          ? `**${escapeLarkCardText(zh ? "等待下方审批确认" : "Waiting for approval below")}**\n${larkGreyText(
              zh
                ? "请在下方独立审批卡中操作，完成后将自动继续执行。"
                : "Respond on the dedicated approval card below to continue."
            )}${expiry}`
          : `**${escapeLarkCardText(i18n.actionNeeded)}**\n${larkGreyText(
              requiresAppSquadReview(snapshot)
                ? zh
                  ? "此审查需要补充参数或选择恢复主机，请在详情页中完成。"
                  : "This review requires structured parameters — open details in Cognia to complete it."
                : i18n.approvalHint
            )}${expiry}`,
        "warning",
        LARK_ICON.approval
      )
    )
  }

  // Build balanced footer action bar: control buttons left, open_details right.
  let detailsButton: Record<string, unknown> | undefined
  const controlButtons: Record<string, unknown>[] = []
  for (const btn of actions) {
    const behaviors = btn.behaviors as Array<{ type?: string }> | undefined
    if (behaviors?.[0]?.type === "open_url" && !detailsButton) {
      detailsButton = btn
    } else {
      controlButtons.push(btn)
    }
  }
  let actionsBlock: Record<string, unknown> | undefined
  if (controlButtons.length > 0 && detailsButton) {
    actionsBlock = {
      tag: "column_set",
      element_id: ACTIONS_ELEMENT_ID,
      flex_mode: "none",
      horizontal_spacing: "8px",
      columns: [
        ...controlButtons.map((button) => ({
          tag: "column",
          width: "auto",
          vertical_align: "center",
          elements: [button],
        })),
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          horizontal_align: "right",
          vertical_align: "center",
          elements: [detailsButton],
        },
      ],
    }
  } else if (detailsButton) {
    const footerHint = zh
      ? snapshot.status === "completed"
        ? "执行已收敛为终态"
        : statusLabel
      : snapshot.status === "completed"
        ? "Run completed"
        : statusLabel
    actionsBlock = {
      tag: "column_set",
      element_id: ACTIONS_ELEMENT_ID,
      flex_mode: "none",
      horizontal_spacing: "8px",
      columns: [
        {
          tag: "column",
          width: "weighted",
          weight: 1,
          vertical_align: "center",
          elements: [
            larkMarkdown(larkGreyText(escapeLarkCardText(footerHint)), { text_size: "notation" }),
          ],
        },
        {
          tag: "column",
          width: "auto",
          horizontal_align: "right",
          vertical_align: "center",
          elements: [detailsButton],
        },
      ],
    }
  } else if (controlButtons.length > 0) {
    actionsBlock = larkButtonRow(controlButtons, { element_id: ACTIONS_ELEMENT_ID })
  }

  const workerPanels = subagentPanelElements(snapshot)
  const artifactsBlock = artifactElements(snapshot, presentation)
  const hasFooter = Boolean(actionsBlock || steerForm)

  return {
    schema: "2.0",
    config: {
      update_multi: true,
      ...(snapshot.workflowGraph && !snapshot.pendingInterrupt
        ? { enable_forward_interaction: true }
        : {}),
      ...larkCardConfigStyle(presentation),
      width_mode: presentation.width,
      streaming_mode: streaming,
      summary: { content: `${title}: ${statusLabel}` },
      streaming_config: {
        print_frequency_ms: { default: 70, android: 70, ios: 70, pc: 70 },
        print_step: { default: 1, android: 1, ios: 1, pc: 1 },
        print_strategy: "fast",
      },
    },
    header: {
      ...larkCardHeader({
        title: statusLabel,
        subtitle: clamp(title, 120),
        icon: look.icon,
        tone: look.tone,
        tags: presentation.headerTags ? undefined : autoTags,
      }),
      ...larkCardHeaderExtras(presentation),
      template: larkCardHeaderTheme(presentation, larkToneTemplate(look.tone)),
    },
    body: {
      ...larkCardBodyStyle(presentation),
      elements: [
        ...calloutElements,
        ...workflowElements(snapshot, detailsUrl, workflowDisplay),
        // With a live COT message the process timeline renders above; keep the
        // summary element inside a crisp subtle metric bar (same element_id so
        // stream_summary mutations keep working smoothly). Without COT the
        // borderless grey-50 collapsible panel carries the grouped timeline.
        cotActive
          ? larkInteractiveContainer({
              backgroundStyle: "grey-50",
              hasBorder: false,
              cornerRadius: "8px",
              padding: "8px 12px 8px 12px",
              elements: [summaryElement(snapshot, cotActive, presentation)],
            })
          : {
              ...larkCollapsiblePanel({
                title: i18n.activityHeading(larkActivityCount(snapshot)),
                elementId: "run_progress",
                borderless: true,
                backgroundColor: "grey-50",
                expanded:
                  presentation.history === "expanded" ||
                  (presentation.history === "auto" &&
                    !dedicatedCard &&
                    !["completed", "failed", "cancelled"].includes(snapshot.status)),
                elements: [summaryElement(snapshot, cotActive, presentation)],
              }),
              ...larkCardPanelStyle(presentation),
            },
        ...workerPanels,
        ...artifactsBlock,
        ...(hasFooter ? [{ tag: "hr", margin: "4px 0 0 0" }] : []),
        ...(actionsBlock ? [actionsBlock] : []),
        ...(steerForm ? [steerForm] : []),
        // Telemetry strip (`run_status`) lives at the very bottom so execution
        // content takes top billing while preserving incremental CardKit updates.
        ...(!cotActive ? [statusElement(snapshot, presentation)] : []),
      ],
    },
  }
}

/** Keep fallback edits on the same Card 2.0 schema as native messages. */
export function buildLarkRunFallbackSegment(
  snapshot: RunProjectionSnapshot,
  webBase?: string | null,
  preferences?: unknown,
  workflowDisplay: WorkflowCardDisplayOptions = {}
): MessageSegment {
  return {
    type: "card",
    card: {
      kind: "lark",
      payload: JSON.parse(
        serializeCard(
          snapshot,
          false,
          webBase,
          false,
          normalizeLarkCardPresentation(preferences),
          workflowDisplay
        )
      ),
    },
  }
}

const LARK_CARD_TEXT_ENCODER = new TextEncoder()

function serializeCard(
  snapshot: RunProjectionSnapshot,
  streaming: boolean,
  webBase?: string | null,
  cotActive = false,
  presentation: LarkCardPresentation = DEFAULT_LARK_CARD_PRESENTATION,
  workflowDisplay: WorkflowCardDisplayOptions = {}
): string {
  let json = JSON.stringify(
    cardJson(snapshot, streaming, webBase, cotActive, presentation, workflowDisplay)
  )
  if (LARK_CARD_TEXT_ENCODER.encode(json).byteLength <= CARD_LIMIT_BYTES) return json
  json = JSON.stringify(
    cardJson(
      trimCardSnapshot(snapshot),
      streaming,
      webBase,
      cotActive,
      presentation,
      workflowDisplay
    )
  )
  if (LARK_CARD_TEXT_ENCODER.encode(json).byteLength > CARD_LIMIT_BYTES) {
    throw new Error("Lark CardKit projection exceeds 30KB after safe trimming")
  }
  return json
}

function trimCardSnapshot(snapshot: RunProjectionSnapshot): RunProjectionSnapshot {
  const activities = runActivitiesForPresentation(snapshot)
  return {
    ...snapshot,
    activities: activities.slice(0, 4),
    omittedActivityCount: (snapshot.omittedActivityCount ?? 0) + Math.max(0, activities.length - 4),
    activeSteps: snapshot.activeSteps.slice(0, 2),
    recentSteps: [],
    pendingSteps: snapshot.pendingSteps.slice(0, 2),
    artifacts: [],
    ...(snapshot.workflowGraph
      ? {
          workflowGraph: {
            ...snapshot.workflowGraph,
            nodes: snapshot.workflowGraph.nodes.slice(0, 10).map((node) => ({
              ...node,
              title: node.title.length > 32 ? `${node.title.slice(0, 31)}…` : node.title,
            })),
          },
        }
      : {}),
  }
}

function cardNeedsTrimming(
  snapshot: RunProjectionSnapshot,
  webBase: string | null | undefined,
  cotActive: boolean,
  presentation: LarkCardPresentation,
  workflowDisplay: WorkflowCardDisplayOptions = {}
): boolean {
  const card = cardJson(
    snapshot,
    ["running", "queued"].includes(snapshot.status),
    webBase,
    cotActive,
    presentation,
    workflowDisplay
  )
  return LARK_CARD_TEXT_ENCODER.encode(JSON.stringify(card)).byteLength > CARD_LIMIT_BYTES
}

function summaryContent(
  snapshot: RunProjectionSnapshot,
  cotActive = false,
  presentation: LarkCardPresentation = DEFAULT_LARK_CARD_PRESENTATION
): string {
  if (cotActive) return statusContent(snapshot, true, presentation)
  // Keep elapsed time outside this element: heartbeats must not rewrite the
  // process history or disrupt the reader's position in the expanded panel.
  return formatLarkRunTimeline(snapshot, resolveActivityI18n(snapshot.locale))
}

function summaryElement(
  snapshot: RunProjectionSnapshot,
  cotActive = false,
  presentation: LarkCardPresentation = DEFAULT_LARK_CARD_PRESENTATION,
  elementId = SUMMARY_ELEMENT_ID
): Record<string, unknown> {
  return larkMarkdown(summaryContent(snapshot, cotActive, presentation), {
    element_id: elementId,
    text_size: "notation",
  })
}

function statusElement(
  snapshot: RunProjectionSnapshot,
  presentation: LarkCardPresentation = DEFAULT_LARK_CARD_PRESENTATION
): Record<string, unknown> {
  const customStyle = larkCardMarkdownStyle(presentation)
  return {
    tag: "markdown",
    element_id: STATUS_ELEMENT_ID,
    ...(Object.keys(customStyle).length > 0 ? customStyle : { text_size: "notation" }),
    margin: "-2px 0 -4px 0",
    content: statusContent(snapshot, false, presentation),
  }
}

function statusContent(
  snapshot: RunProjectionSnapshot,
  _cotActive = false,
  presentation: LarkCardPresentation = DEFAULT_LARK_CARD_PRESENTATION
): string {
  const i18n = resolveActivityI18n(snapshot.locale)
  const zh = snapshot.locale?.toLowerCase().startsWith("zh") === true
  const hasPlan =
    snapshot.kind === "workflow" ||
    snapshot.kind === "plan" ||
    snapshot.planVersion !== undefined ||
    runMilestonesForPresentation(snapshot) !== undefined
  const tools = runActivitiesForPresentation(snapshot).filter(
    (activity) => activity.kind === "tool"
  )
  const toolCount = snapshot.toolCount ?? tools.length
  const failedToolCount =
    snapshot.failedToolCount ??
    tools.filter(
      (activity) =>
        activity.status === "failed" ||
        activity.approval?.status === "denied" ||
        activity.approval?.status === "expired"
    ).length
  const usageTokens =
    snapshot.usage && snapshot.usage.totalTokens > 0
      ? snapshot.usage.totalTokens >= 1_000
        ? `${(snapshot.usage.totalTokens / 1_000).toFixed(1)}k tokens`
        : `${snapshot.usage.totalTokens} tokens`
      : undefined
  const usageCost =
    snapshot.usage && typeof snapshot.usage.costUsd === "number" && snapshot.usage.costUsd > 0
      ? `$${snapshot.usage.costUsd.toFixed(snapshot.usage.costUsd < 0.01 ? 4 : 2)}`
      : undefined
  const usageSegment = usageTokens
    ? `${larkGreyText(zh ? "用量" : "Usage")} **${escapeLarkCardText(usageTokens)}**${usageCost ? ` ${larkGreyText(`(${usageCost})`)}` : ""}`
    : undefined

  const elapsedFormatted = presentation.showElapsed
    ? i18n.runElapsed(snapshot.elapsedMs / 1000)
    : undefined
  const elapsedSegment = elapsedFormatted
    ? zh && elapsedFormatted.startsWith("用时 ")
      ? `${larkGreyText("用时")} **${escapeLarkCardText(elapsedFormatted.slice(3))}**`
      : `${larkGreyText(zh ? "用时" : "Elapsed")} **${escapeLarkCardText(elapsedFormatted)}**`
    : undefined
  const progressSegment = presentation.showProgress
    ? !hasPlan
      ? `${larkGreyText(zh ? "工具" : "Tools")} **${escapeLarkCardText(i18n.toolSummary(toolCount, failedToolCount))}**`
      : snapshot.progress.trustworthy && snapshot.progress.total > 0
        ? `${larkGreyText(i18n.progressLabel)} **${snapshot.progress.completed}/${snapshot.progress.total}**`
        : `**${escapeLarkCardText(i18n.completedActivities(snapshot.progress.completed))}**`
    : undefined

  const measures = [elapsedSegment, progressSegment, usageSegment].filter(Boolean)
  const overview = measures.length ? measures.join(` ${larkGreyText("·")} `) : undefined
  // An empty markdown element is not a valid card component.
  return overview || larkGreyText(i18n.runStatus(snapshot.status))
}

function actionsElement(
  snapshot: RunProjectionSnapshot,
  webBase?: string | null,
  cotActive = false,
  presentation: LarkCardPresentation = DEFAULT_LARK_CARD_PRESENTATION,
  workflowDisplay: WorkflowCardDisplayOptions = {}
): Record<string, unknown> {
  const card = cardJson(snapshot, true, webBase, cotActive, presentation, workflowDisplay) as {
    body: { elements: Array<Record<string, unknown> & { element_id?: string }> }
  }
  return (
    card.body.elements.find((element) => element.element_id === ACTIONS_ELEMENT_ID) ?? {
      tag: "column_set",
      columns: [],
      element_id: ACTIONS_ELEMENT_ID,
    }
  )
}

/** Only acknowledged, rendered content participates in no-op detection. */
function renderedContent(
  snapshot: RunProjectionSnapshot,
  webBase?: string | null,
  cotActive = false,
  presentation: LarkCardPresentation = DEFAULT_LARK_CARD_PRESENTATION,
  workflowDisplay: WorkflowCardDisplayOptions = {}
): Record<Exclude<PendingCardMutation["operation"], "batch_update">, string> {
  const visible = cardNeedsTrimming(snapshot, webBase, cotActive, presentation, workflowDisplay)
    ? trimCardSnapshot(snapshot)
    : snapshot
  return {
    stream_summary: deterministicUuid(summaryContent(visible, cotActive, presentation)),
    update_summary: deterministicUuid(
      JSON.stringify(summaryElement(visible, cotActive, presentation))
    ),
    update_status: deterministicUuid(JSON.stringify(statusElement(visible, presentation))),
    update_actions: deterministicUuid(
      JSON.stringify(actionsElement(visible, webBase, cotActive, presentation, workflowDisplay))
    ),
    replace_card: deterministicUuid(
      serializeCard(
        snapshot,
        ["running", "queued"].includes(snapshot.status),
        webBase,
        cotActive,
        presentation,
        workflowDisplay
      )
    ),
  }
}

const followUpItems = buildFollowUpItems

function state(ref: RunPresentationRef): LarkCardState {
  const cardId = ref.opaqueState?.cardId
  const lastAcknowledgedSequence =
    ref.opaqueState?.lastAcknowledgedSequence ?? ref.opaqueState?.sequence
  const cardCreatedAt = ref.opaqueState?.[CARD_CREATED_AT_KEY]
  const target = ref.opaqueState?.target
  const elementIds = ref.opaqueState?.elementIds
  const pendingMutation = ref.opaqueState?.pendingMutation
  if (
    typeof cardId !== "string" ||
    typeof lastAcknowledgedSequence !== "number" ||
    typeof cardCreatedAt !== "number" ||
    !target ||
    typeof target !== "object"
  ) {
    throw new Error("Invalid Lark CardKit presentation reference")
  }
  const resolvedElementIds =
    elementIds && typeof elementIds === "object"
      ? (elementIds as LarkCardState["elementIds"])
      : { summary: SUMMARY_ELEMENT_ID, actions: ACTIONS_ELEMENT_ID }
  return {
    cardId,
    lastAcknowledgedSequence,
    cardCreatedAt,
    target: target as RunPresentationTarget,
    elementIds: resolvedElementIds,
    ...(isSafePendingMutation(pendingMutation, cardId, resolvedElementIds)
      ? { pendingMutation: pendingMutation as PendingCardMutation }
      : {}),
    hasActions:
      typeof ref.opaqueState?.hasActions === "boolean" ? ref.opaqueState.hasActions : false,
    hasSteerForm:
      typeof ref.opaqueState?.hasSteerForm === "boolean" ? ref.opaqueState.hasSteerForm : false,
    ...(typeof ref.opaqueState?.presentedSteerRevision === "number"
      ? { presentedSteerRevision: ref.opaqueState.presentedSteerRevision }
      : {}),
  }
}

function errorCode(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "number" ? code : undefined
}

/** A topic conversation, or a private chat that answers in its messages' threads. */
function presentsInThread(delivery: ConversationDeliveryTarget): boolean {
  return (
    Boolean(delivery.address.topicId) ||
    privateThreadReplyAnchor(delivery.conversationRef) !== undefined
  )
}

function sendTarget(target: RunPresentationTarget): ConversationDeliveryTarget {
  if (!target.deliveryTarget) {
    throw new Error("Lark run presentation requires a persisted delivery target")
  }
  return target.deliveryTarget
}

export function createLarkRunPresentationDriver(
  request: LarkRunRequest,
  options: LarkRunPresentationDriverOptions = {}
): RunPresentationDriver {
  const sleep = options.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  const presentation = normalizeLarkCardPresentation(options.presentation)
  const cot = options.cot === false ? undefined : createLarkCotClient(request, { sleep, now })

  async function react(
    ref: RunPresentationRef,
    target: RunPresentationTarget,
    emoji: string,
    checkpoint?: (ref: RunPresentationRef) => Promise<void>
  ): Promise<RunPresentationRef> {
    const messageId = target.sourceMessageId ?? target.deliveryTarget?.sourceMessageId
    if (!options.statusReactions || !messageId) return ref
    const previous = ref.opaqueState?.statusReaction as { id: string; emoji: string } | undefined
    const cleanup = new Set((ref.opaqueState?.reactionCleanup as string[] | undefined) ?? [])
    let next = ref
    try {
      if (previous?.emoji !== emoji) {
        const response = (await request(
          "POST",
          `/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
          {
            reaction_type: { emoji_type: emoji },
          }
        )) as { data?: { reaction_id?: string } }
        const id = response.data?.reaction_id
        if (!id) return ref
        if (previous?.id && previous.id !== id) cleanup.add(previous.id)
        next = {
          ...ref,
          opaqueState: {
            ...ref.opaqueState,
            statusReaction: { id, emoji },
            reactionCleanup: [...cleanup],
          },
        }
        await checkpoint?.(next)
      }
      for (const id of cleanup) {
        try {
          await request(
            "DELETE",
            `/im/v1/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(id)}`,
            {}
          )
          cleanup.delete(id)
        } catch {
          /* Retain the bot-owned id for the next mutation's cleanup. */
        }
      }
      if (
        cleanup.size !== ((next.opaqueState?.reactionCleanup as string[] | undefined)?.length ?? 0)
      ) {
        next = { ...next, opaqueState: { ...next.opaqueState, reactionCleanup: [...cleanup] } }
        await checkpoint?.(next)
      }
      return next
    } catch {
      // A missing reaction scope must not prevent the answer or status card.
      return next
    }
  }

  const reactionFor = (snapshot: RunProjectionSnapshot): string =>
    ({
      queued: "Get",
      running: "OnIt",
      waiting: "THINKING",
      paused: "OneSecond",
      recovery_required: "ERROR",
      completed: "DONE",
      failed: "ERROR",
      cancelled: "ENOUGH",
    })[snapshot.status]

  async function requestMutation(mutation: PendingCardMutation): Promise<void> {
    let lastError: unknown
    for (let attempt = 0; attempt < MAX_MUTATION_ATTEMPTS; attempt += 1) {
      try {
        await request(mutation.method, mutation.path, mutation.body)
        return
      } catch (error) {
        lastError = error
        const code = errorCode(error)
        if ([200740, 200750, 300317].includes(code ?? -1)) throw error
        if (
          code !== undefined &&
          code !== 200810 &&
          code !== 230002 &&
          !LARK_RATE_LIMIT_CODES.has(code)
        ) {
          throw error
        }
        if (attempt + 1 >= MAX_MUTATION_ATTEMPTS) break
        await sleep(code === 200810 ? 150 * (attempt + 1) : 100 * 2 ** attempt)
      }
    }
    throw lastError
  }

  async function sendCard(
    target: RunPresentationTarget,
    cardId: string,
    snapshot: RunProjectionSnapshot
  ): Promise<string | undefined> {
    const delivery = sendTarget(target)
    const content = JSON.stringify({ type: "card", data: { card_id: cardId } })
    // Scope send idempotency UUID by `cardId` so a replacement card never
    // collides with the original card's Feishu 1-hour deduplication key.
    const uuid = deterministicUuid(
      `card-send:${snapshot.runId}:${delivery.address.conversationKey}:${cardId}`
    )
    if (presentsInThread(delivery)) {
      const anchor = delivery.sourceMessageId ?? target.sourceMessageId
      if (!anchor) throw new Error("Lark topic presentation has no valid reply anchor")
      const sent = (await request("POST", `/im/v1/messages/${encodeURIComponent(anchor)}/reply`, {
        msg_type: "interactive",
        content,
        reply_in_thread: true,
        uuid,
      })) as { data?: { message_id?: string } }
      return sent.data?.message_id
    }
    const sent = (await request("POST", "/im/v1/messages?receive_id_type=chat_id", {
      receive_id: delivery.address.containerId,
      msg_type: "interactive",
      content,
      uuid,
    })) as { data?: { message_id?: string } }
    return sent.data?.message_id
  }

  /**
   * Project the snapshot diff into the live COT message and persist the
   * advanced projection. The write lands BEFORE the projection checkpoint so
   * a failed write re-derives the same diff on the next mutation (the
   * projector is deterministic given the same prior state + snapshot).
   * Every failure degrades to a persisted `disabled` state — the COT path
   * never throws into the card flow. One strike disables for the run.
   */
  async function syncCot(
    ref: RunPresentationRef,
    snapshot: RunProjectionSnapshot,
    checkpoint?: (ref: RunPresentationRef) => Promise<void>
  ): Promise<RunPresentationRef> {
    const current = cotOpaqueState(ref)
    if (!cot || current?.status !== "active") return ref
    const {
      events,
      state: projection,
      terminalReason,
      budgetExhausted,
    } = projectLarkCotEvents(
      current.projection,
      snapshot,
      resolveActivityI18n(snapshot.locale),
      now()
    )
    if (events.length === 0 && projection === current.projection) return ref
    const handle = { cotId: current.cotId, messageId: current.messageId }
    try {
      if (events.length > 0) await cot.write(handle, events)
      // Feishu requires an explicit /message_cot/complete call for BOTH done
      // and error terminals (and budget rotation) so the COT header transitions
      // from "任务进行中" to "任务已完成 ⌄".
      if (budgetExhausted) {
        await cot.complete(handle, "done")
        const segmentIndex =
          typeof ref.opaqueState?.cotSegmentIndex === "number" ? ref.opaqueState.cotSegmentIndex : 1
        const target = ref.opaqueState?.target as RunPresentationTarget | undefined
        const delivery = target?.deliveryTarget
        const chatId = delivery?.address.containerId
        if (segmentIndex < 5 && delivery && chatId) {
          try {
            const inThread = presentsInThread(delivery)
            const anchor = target.sourceMessageId ?? delivery.sourceMessageId
            if (!inThread || anchor) {
              const nextHandle = await cot.create({
                chatId,
                ...(anchor ? { originMessageId: anchor } : {}),
                ...(inThread ? { replyInThread: true } : {}),
              })
              const nextSegRef: RunPresentationRef = {
                ...ref,
                opaqueState: {
                  ...ref.opaqueState,
                  cotSegmentIndex: segmentIndex + 1,
                  cot: {
                    status: "active",
                    cotId: nextHandle.cotId,
                    messageId: nextHandle.messageId,
                    projection: createLarkCotProjectionState(),
                  },
                },
              }
              await checkpoint?.(nextSegRef)
              return nextSegRef
            }
          } catch {
            // Fall through cleanly to card-only fallback when segment rotation fails.
          }
        }
        const rotated: RunPresentationRef = {
          ...ref,
          opaqueState: { ...ref.opaqueState, cot: { status: "disabled", reason: "budget" } },
        }
        await checkpoint?.(rotated)
        return rotated
      }
      if (terminalReason) await cot.complete(handle, terminalReason)
    } catch (error) {
      const unsupported = isLarkCotUnsupportedError(error)
      const reason = unsupported
        ? "unsupported"
        : errorCode(error) === 230001
          ? "param_invalid"
          : "write_failed"
      if (unsupported) {
        const adapterId = (ref.opaqueState?.target as RunPresentationTarget | undefined)?.adapterId
        if (adapterId) rememberLarkCotUnsupported(adapterId, reason, now())
      }
      const disabled: RunPresentationRef = {
        ...ref,
        opaqueState: { ...ref.opaqueState, cot: { status: "disabled", reason } },
      }
      await checkpoint?.(disabled)
      return disabled
    }
    const next: RunPresentationRef = {
      ...ref,
      opaqueState: { ...ref.opaqueState, cot: { ...current, projection } },
    }
    await checkpoint?.(next)
    return next
  }

  /**
   * Create the COT message ahead of the card (so it renders above it) and
   * write the initial event batch. Skipped entirely when the feature is off,
   * the adapter is already known to lack message_cot, or the target cannot
   * anchor one — a topic conversation needs `origin_message_id` because
   * message_cot has no reply_in_thread. Failure never fails `open()`: the
   * disabled state is checkpointed and the card proceeds exactly as before.
   */
  async function maybeOpenCot(
    ref: RunPresentationRef,
    target: RunPresentationTarget,
    snapshot: RunProjectionSnapshot,
    checkpoint?: (ref: RunPresentationRef) => Promise<void>
  ): Promise<RunPresentationRef> {
    if (!cot || presentation.processMode === "card") return ref
    const existing = cotOpaqueState(ref)
    if (existing?.status === "disabled") return ref
    if (existing?.status === "active") {
      // A retried open after the create checkpoint: the COT already exists —
      // flush the current diff (a same-snapshot retry emits nothing).
      return syncCot(ref, snapshot, checkpoint)
    }
    const disable = async (reason: string): Promise<RunPresentationRef> => {
      const next: RunPresentationRef = {
        ...ref,
        opaqueState: { ...ref.opaqueState, cot: { status: "disabled", reason } },
      }
      await checkpoint?.(next)
      return next
    }
    if (isLarkCotKnownUnsupported(target.adapterId, now())) return disable("unsupported")
    const delivery = target.deliveryTarget
    const chatId = delivery?.address.containerId
    if (!delivery || !chatId) return ref
    const inThread = presentsInThread(delivery)
    const anchor = target.sourceMessageId ?? delivery.sourceMessageId
    // Thread COT requires a real anchor message so `reply_in_thread: true`
    // stays inside the topic rather than posting to the main chat.
    if (inThread && !anchor) return disable("thread")
    let handle: { cotId: string; messageId: string }
    try {
      handle = await cot.create({
        chatId,
        ...(anchor ? { originMessageId: anchor } : {}),
        ...(inThread ? { replyInThread: true } : {}),
      })
    } catch (error) {
      if (isLarkCotUnsupportedError(error)) {
        rememberLarkCotUnsupported(target.adapterId, "unsupported", now())
        return disable("unsupported")
      }
      return disable("create_failed")
    }
    const active: RunPresentationRef = {
      ...ref,
      opaqueState: {
        ...ref.opaqueState,
        cot: {
          status: "active",
          cotId: handle.cotId,
          messageId: handle.messageId,
          projection: createLarkCotProjectionState(),
        },
      },
    }
    // Persist the handle before the first write: a retry must reuse this COT
    // instead of creating a duplicate message.
    await checkpoint?.(active)
    return syncCot(active, snapshot, checkpoint)
  }

  function workflowDisplayFor(
    ref: RunPresentationRef | undefined,
    snapshot: RunProjectionSnapshot
  ): WorkflowCardDisplayOptions {
    const cached = workflowDagImageState(ref)
    const sig = graphSignature(snapshot)
    const dagImageKey = cached && cached.signature === sig ? cached.imageKey : undefined
    const rawStep = ref?.opaqueState?.workflowViewStep
    const viewStep = typeof rawStep === "number" && Number.isSafeInteger(rawStep) ? rawStep : 0
    return {
      ...(dagImageKey ? { dagImageKey } : {}),
      viewMode: resolveWorkflowViewMode(ref, dagImageKey),
      viewStep,
    }
  }

  /**
   * Render and upload the workflow DAG topology PNG once per graph state change,
   * caching `{ signature, imageKey }` inside `opaqueState.workflowDagImage`.
   * Any failure degrades silently to native stage cards / table.
   */
  async function ensureWorkflowDagImage(
    ref: RunPresentationRef,
    snapshot: RunProjectionSnapshot,
    checkpoint?: (ref: RunPresentationRef) => Promise<void>
  ): Promise<RunPresentationRef> {
    const graph = snapshot.workflowGraph
    if (!graph?.nodes.length || !options.uploadImage) return ref
    // Fail closed: never rasterize and upload workflow graph data containing leaking PII.
    if (!hasNoLeakingPiiDeep(graph)) return ref
    const sig = graphSignature(snapshot)
    const cached = workflowDagImageState(ref)
    if (cached && cached.signature === sig) return ref
    try {
      const renderFn = options.renderWorkflowDagImage ?? renderWorkflowDagPngDataUrl
      const dataUrl = await renderFn(graph, snapshot.locale)
      if (!dataUrl) return ref
      const imageKey = await options.uploadImage(dataUrl)
      if (!imageKey) return ref
      const next: RunPresentationRef = {
        ...ref,
        opaqueState: {
          ...ref.opaqueState,
          workflowDagImage: { signature: sig, imageKey },
        },
      }
      await checkpoint?.(next)
      return next
    } catch {
      return ref
    }
  }

  async function ensureFollowUpControl(
    ref: RunPresentationRef,
    target: RunPresentationTarget,
    snapshot: RunProjectionSnapshot,
    checkpoint?: (ref: RunPresentationRef) => Promise<void>
  ): Promise<RunPresentationRef> {
    const platformMessageId = ref.platformMessageId
    const shouldPushExternalBubbles =
      options.followUpBubbles === true &&
      !["completed", "failed", "cancelled"].includes(snapshot.status)
    if (
      platformMessageId &&
      target.deliveryTarget &&
      (!shouldPushExternalBubbles ||
        target.deliveryTarget.address.scopeKind === "thread" ||
        presentsInThread(target.deliveryTarget))
    ) {
      const next = {
        ...ref,
        opaqueState: {
          ...ref.opaqueState,
          followUpControl: {
            platformMessageId,
            runId: snapshot.runId,
            revision: snapshot.revision,
            createdAt: now(),
            expiresAt: now() + 600_000,
            items: followUpItems(snapshot),
          },
        },
      }
      await checkpoint?.(next)
      return next
    }
    if (
      !platformMessageId ||
      target.deliveryTarget?.address.scopeKind !== "private" ||
      snapshot.allowedActions.length === 0 ||
      ref.opaqueState?.followUpControl
    ) {
      return ref
    }
    const pending = ref.opaqueState?.pendingFollowUpControl as FollowUpControlState | undefined
    const createdAt = now()
    const followUpControl: FollowUpControlState = pending ?? {
      platformMessageId,
      runId: snapshot.runId,
      revision: snapshot.revision,
      createdAt,
      expiresAt: createdAt + 600_000,
      items: followUpItems(snapshot),
    }
    const pushableItems = followUpControl.items
      .filter((item) => item.match !== "prefix")
      .slice(0, 3)
    if (pushableItems.length === 0) {
      const acknowledged = {
        ...ref,
        opaqueState: {
          ...ref.opaqueState,
          pendingFollowUpControl: undefined,
          followUpFallbackReason: undefined,
          followUpControl,
        },
      }
      await checkpoint?.(acknowledged)
      return acknowledged
    }
    const pendingRef: RunPresentationRef = {
      ...ref,
      opaqueState: { ...ref.opaqueState, pendingFollowUpControl: followUpControl },
    }
    await checkpoint?.(pendingRef)
    try {
      await request(
        "POST",
        `/im/v1/messages/${encodeURIComponent(platformMessageId)}/push_follow_up`,
        {
          follow_ups: pushableItems.map((item) => ({
            content: item.content,
            i18n_contents: [
              { language: "zh_cn", content: item.localizedContent },
              { language: "en_us", content: item.content },
            ],
          })),
        }
      )
      const acknowledged = {
        ...ref,
        opaqueState: {
          ...ref.opaqueState,
          pendingFollowUpControl: undefined,
          followUpFallbackReason: undefined,
          followUpControl,
        },
      }
      await checkpoint?.(acknowledged)
      return acknowledged
    } catch (error) {
      const code = errorCode(error)
      if (code === 230008) {
        const reconciled = {
          ...ref,
          opaqueState: {
            ...ref.opaqueState,
            pendingFollowUpControl: undefined,
            followUpFallbackReason: undefined,
            followUpControl,
          },
        }
        await checkpoint?.(reconciled)
        return reconciled
      }
      const degraded = {
        ...ref,
        opaqueState: {
          ...ref.opaqueState,
          ...(code === undefined ? { pendingFollowUpControl: followUpControl } : {}),
          followUpFallbackReason:
            code === undefined ? "delivery_unknown" : `lark_follow_up_${code}`,
        },
      }
      await checkpoint?.(degraded)
      return degraded
    }
  }

  async function openCard(
    target: RunPresentationTarget,
    snapshot: RunProjectionSnapshot,
    checkpoint?: (ref: RunPresentationRef) => Promise<void>,
    previousRef?: RunPresentationRef
  ): Promise<RunPresentationRef> {
    const previousCreate = previousRef?.opaqueState?.pendingCreate as PendingCardCreate | undefined
    const pendingCreate: PendingCardCreate = previousCreate ?? {
      uuid: deterministicUuid(`card-create:${snapshot.runId}:${target.conversationKey}`),
      target,
      createdAt: now(),
    }
    await checkpoint?.({
      ...previousRef,
      opaqueState: { ...previousRef?.opaqueState, pendingCreate },
    })
    const cotActive = cotOpaqueState(previousRef)?.status === "active"
    const workflowDisplay = workflowDisplayFor(previousRef, snapshot)
    const created = (await request("POST", "/cardkit/v1/cards", {
      type: "card_json",
      data: serializeCard(
        snapshot,
        ["running", "queued"].includes(snapshot.status),
        options.webEntryBaseUrl,
        cotActive,
        presentation,
        workflowDisplay
      ),
      uuid: pendingCreate.uuid,
    })) as { data?: { card_id?: string } }
    const cardId = created.data?.card_id
    if (!cardId) throw new Error("Lark CardKit create response omitted card_id")
    const provisional: RunPresentationRef = {
      opaqueState: {
        ...previousRef?.opaqueState,
        cardId,
        lastAcknowledgedSequence: 0,
        [CARD_CREATED_AT_KEY]: now(),
        elementIds: { summary: SUMMARY_ELEMENT_ID, actions: ACTIONS_ELEMENT_ID },
        target,
        hasActions: hasRenderedCardActions(snapshot, options.webEntryBaseUrl),
        hasSteerForm: snapshot.allowedActions.includes("steer"),
        presentedSteerRevision: snapshot.allowedActions.includes("steer")
          ? snapshot.revision
          : undefined,
        presentedStatus: snapshot.status,
        presentedDedicatedApproval: hasDedicatedApprovalCard(snapshot),
        presentedGraph: graphSignature(snapshot),
        presentedWorkflowView: workflowDisplay.viewMode,
        presentedWorkflowDagKey: workflowDisplay.dagImageKey ?? "",
        presentedActivityCount: larkActivityCount(snapshot),
        presentedTrimmed: cardNeedsTrimming(
          snapshot,
          options.webEntryBaseUrl,
          cotActive,
          presentation,
          workflowDisplay
        ),
        presentedCot: cotActive,
        presentedLayout: CARD_LAYOUT_VERSION,
        presentedPreferences: JSON.stringify(presentation),
        presentedContent: renderedContent(
          snapshot,
          options.webEntryBaseUrl,
          cotActive,
          presentation,
          workflowDisplay
        ),
        pendingCreate: undefined,
      },
    }
    await checkpoint?.(provisional)
    const platformMessageId = await sendCard(target, cardId, snapshot)
    const result = await ensureFollowUpControl(
      { ...provisional, platformMessageId },
      target,
      snapshot,
      checkpoint
    )
    await checkpoint?.(result)
    return result
  }

  /**
   * Replace an expired/unrecoverable CardKit entity without stranding the live
   * binding on an unsent `cardId`. Keeps the previous `cardId` and
   * `platformMessageId` intact while staging the replacement in
   * `opaqueState.pendingReplacement`, and swaps both atomically only after
   * `sendCard` returns the new Feishu `message_id`.
   */
  async function replaceCard(
    previousRef: RunPresentationRef,
    target: RunPresentationTarget,
    snapshot: RunProjectionSnapshot,
    checkpoint?: (ref: RunPresentationRef) => Promise<void>
  ): Promise<{ ref: RunPresentationRef; resumedExistingCard: boolean }> {
    const existing = previousRef.opaqueState?.pendingReplacement as
      PendingCardReplacement | undefined
    const resumedExistingCard = Boolean(existing?.cardId)
    const generation =
      existing?.generation ??
      ((previousRef.opaqueState?.replacementGeneration as number | undefined) ?? 0) + 1
    const pendingReplacement: PendingCardReplacement = existing ?? {
      uuid: deterministicUuid(
        `card-create:${snapshot.runId}:${target.conversationKey}:replace:${generation}`
      ),
      generation,
      target,
      createdAt: now(),
    }
    const cotState = cotOpaqueState(previousRef)
    const cotActive = cotState?.status === "active"
    const workflowDisplay = workflowDisplayFor(previousRef, snapshot)
    let cardId = pendingReplacement.cardId
    let cardCreatedAt = pendingReplacement.cardCreatedAt
    if (!cardId) {
      await checkpoint?.({
        ...previousRef,
        opaqueState: {
          ...previousRef.opaqueState,
          pendingReplacement,
        },
      })
      const created = (await request("POST", "/cardkit/v1/cards", {
        type: "card_json",
        data: serializeCard(
          snapshot,
          ["running", "queued"].includes(snapshot.status),
          options.webEntryBaseUrl,
          cotActive,
          presentation,
          workflowDisplay
        ),
        uuid: pendingReplacement.uuid,
      })) as { data?: { card_id?: string } }
      cardId = created.data?.card_id
      if (!cardId) throw new Error("Lark CardKit create response omitted card_id")
      cardCreatedAt = now()
      await checkpoint?.({
        ...previousRef,
        opaqueState: {
          ...previousRef.opaqueState,
          pendingReplacement: {
            ...pendingReplacement,
            cardId,
            cardCreatedAt,
          },
        },
      })
    }
    const platformMessageId = await sendCard(pendingReplacement.target, cardId, snapshot)
    if (!platformMessageId) {
      throw new Error("Lark CardKit replacement send response omitted message_id")
    }
    const swapped: RunPresentationRef = {
      platformMessageId,
      opaqueState: {
        ...(cotState !== undefined ? { cot: cotState } : {}),
        cardId,
        lastAcknowledgedSequence: 0,
        [CARD_CREATED_AT_KEY]: cardCreatedAt ?? now(),
        replacementGeneration: generation,
        elementIds: { summary: SUMMARY_ELEMENT_ID, actions: ACTIONS_ELEMENT_ID },
        target: pendingReplacement.target,
        hasActions: hasRenderedCardActions(snapshot, options.webEntryBaseUrl),
        hasSteerForm: snapshot.allowedActions.includes("steer"),
        presentedSteerRevision:
          !resumedExistingCard && snapshot.allowedActions.includes("steer")
            ? snapshot.revision
            : undefined,
        ...(previousRef.opaqueState?.workflowDagImage
          ? { workflowDagImage: previousRef.opaqueState.workflowDagImage }
          : {}),
        ...(previousRef.opaqueState?.workflowView
          ? { workflowView: previousRef.opaqueState.workflowView }
          : {}),
        presentedStatus: resumedExistingCard ? undefined : snapshot.status,
        presentedDedicatedApproval: resumedExistingCard
          ? undefined
          : hasDedicatedApprovalCard(snapshot),
        presentedGraph: resumedExistingCard ? undefined : graphSignature(snapshot),
        presentedWorkflowView: resumedExistingCard ? undefined : workflowDisplay.viewMode,
        presentedWorkflowDagKey: resumedExistingCard
          ? undefined
          : (workflowDisplay.dagImageKey ?? ""),
        presentedActivityCount: resumedExistingCard ? undefined : larkActivityCount(snapshot),
        presentedTrimmed: resumedExistingCard
          ? undefined
          : cardNeedsTrimming(
              snapshot,
              options.webEntryBaseUrl,
              cotActive,
              presentation,
              workflowDisplay
            ),
        presentedCot: cotActive,
        presentedLayout: CARD_LAYOUT_VERSION,
        presentedPreferences: JSON.stringify(presentation),
        presentedContent: resumedExistingCard
          ? undefined
          : renderedContent(
              snapshot,
              options.webEntryBaseUrl,
              cotActive,
              presentation,
              workflowDisplay
            ),
        pendingCreate: undefined,
        pendingMutation: undefined,
        pendingReplacement: undefined,
      },
    }
    const result = await ensureFollowUpControl(
      swapped,
      pendingReplacement.target,
      snapshot,
      checkpoint
    )
    await checkpoint?.(result)
    return { ref: result, resumedExistingCard }
  }

  async function mutate(
    ref: RunPresentationRef,
    snapshot: RunProjectionSnapshot,
    operation: PendingCardMutation["operation"],
    checkpoint?: (ref: RunPresentationRef) => Promise<void>
  ): Promise<RunPresentationRef> {
    const current = state(ref)
    const cotState = cotOpaqueState(ref)
    const cotActive = cotState?.status === "active"
    const workflowDisplay = workflowDisplayFor(ref, snapshot)
    if (now() - current.cardCreatedAt >= 14 * 24 * 60 * 60 * 1_000) {
      const replaced = await replaceCard(ref, current.target, snapshot, checkpoint)
      return replaced.ref
    }
    const previousContent = ref.opaqueState?.presentedContent as Record<string, string> | undefined
    const rendered: Record<string, string> = {}
    let batchElements: Array<{
      operation: "update_status" | "update_summary" | "update_actions"
      element: Record<string, unknown>
    }> = []
    if (operation === "batch_update") {
      if (!cotActive) {
        batchElements.push({
          operation: "update_status",
          element: statusElement(snapshot, presentation),
        })
      }
      if (!["running", "queued"].includes(snapshot.status)) {
        batchElements.push({
          operation: "update_summary",
          element: summaryElement(snapshot, cotActive, presentation, current.elementIds.summary),
        })
      }
      if (hasRenderedCardActions(snapshot, options.webEntryBaseUrl)) {
        batchElements.push({
          operation: "update_actions",
          element: actionsElement(
            snapshot,
            options.webEntryBaseUrl,
            cotActive,
            presentation,
            workflowDisplay
          ),
        })
      }
      batchElements = batchElements.filter(({ operation: part, element }) => {
        rendered[part] = deterministicUuid(JSON.stringify(element))
        return previousContent?.[part] !== rendered[part]
      })
      // Keep single-element updates cheap, but always reconcile a persisted
      // batch before deriving any fresh mutation from the latest snapshot.
      if (!current.pendingMutation && batchElements.length < 2) {
        return batchElements.length === 0
          ? ref
          : mutate(ref, snapshot, batchElements[0].operation, checkpoint)
      }
    }
    const sequence = current.lastAcknowledgedSequence + 1
    const mutationUuid = (kind: string) =>
      deterministicUuid(`card-mutation:${snapshot.runId}:${sequence}:${kind}`)
    const desired: PendingCardMutation =
      operation === "batch_update"
        ? {
            safetyVersion: MUTATION_SAFETY_VERSION,
            sequence,
            uuid: mutationUuid("batch"),
            operation,
            method: "POST",
            path: `/cardkit/v1/cards/${current.cardId}/batch_update`,
            body: {
              actions: JSON.stringify(
                batchElements.map(({ element }) => ({
                  action: "update_element",
                  params: { element_id: element.element_id, element },
                }))
              ),
              sequence,
              uuid: mutationUuid("batch"),
            },
          }
        : operation === "stream_summary"
          ? {
              safetyVersion: MUTATION_SAFETY_VERSION,
              sequence,
              uuid: mutationUuid("summary"),
              operation,
              method: "PUT",
              path: `/cardkit/v1/cards/${current.cardId}/elements/${current.elementIds.summary}/content`,
              body: {
                content: summaryContent(snapshot, cotActive, presentation),
                sequence,
                uuid: mutationUuid("summary"),
              },
            }
          : operation === "update_actions" ||
              operation === "update_status" ||
              operation === "update_summary"
            ? {
                safetyVersion: MUTATION_SAFETY_VERSION,
                sequence,
                uuid: mutationUuid(operation),
                operation,
                method: "PUT",
                path: `/cardkit/v1/cards/${current.cardId}/elements/${operation === "update_status" ? STATUS_ELEMENT_ID : operation === "update_summary" ? current.elementIds.summary : current.elementIds.actions}`,
                body: {
                  element: JSON.stringify(
                    operation === "update_status"
                      ? statusElement(snapshot, presentation)
                      : operation === "update_summary"
                        ? summaryElement(
                            snapshot,
                            cotActive,
                            presentation,
                            current.elementIds.summary
                          )
                        : actionsElement(
                            snapshot,
                            options.webEntryBaseUrl,
                            cotActive,
                            presentation,
                            workflowDisplay
                          )
                  ),
                  sequence,
                  uuid: mutationUuid(operation),
                },
              }
            : {
                safetyVersion: MUTATION_SAFETY_VERSION,
                sequence,
                uuid: mutationUuid("replace"),
                operation,
                method: "PUT",
                path: `/cardkit/v1/cards/${current.cardId}`,
                body: {
                  card: {
                    type: "card_json",
                    data: serializeCard(
                      snapshot,
                      snapshot.status === "running" || snapshot.status === "queued",
                      options.webEntryBaseUrl,
                      cotActive,
                      presentation,
                      workflowDisplay
                    ),
                  },
                  sequence,
                  uuid: mutationUuid("replace"),
                },
              }
    const content = deterministicUuid(
      operation === "replace_card"
        ? (desired.body.card as { data: string }).data
        : String(desired.body.content ?? desired.body.element ?? desired.body.actions)
    )
    // An ambiguous request must be reconciled even if its desired content is
    // already on screen. Advancing the checkpoint is part of delivery.
    if (!current.pendingMutation && previousContent?.[operation] === content) return ref
    const pending = current.pendingMutation ?? desired
    // Fail closed: never dispatch or checkpoint a card mutation from a snapshot containing leaking PII.
    if (!current.pendingMutation && !hasNoLeakingPiiDeep(snapshot)) return ref
    const pendingRef: RunPresentationRef = {
      ...ref,
      opaqueState: { ...ref.opaqueState, pendingMutation: pending },
    }
    await checkpoint?.(pendingRef)
    try {
      await requestMutation(pending)
    } catch (error) {
      if (
        [300309, 200850].includes(errorCode(error) ?? -1) &&
        pending.operation === "stream_summary"
      ) {
        // Streaming may already be closed on a persisted/recovered card.
        // Retire the rejected operation and repair this SAME card with JSON 2.0.
        return mutate(
          {
            ...ref,
            opaqueState: {
              ...ref.opaqueState,
              pendingMutation: undefined,
              presentedContent: undefined,
              lastAcknowledgedSequence: pending.sequence,
            },
          },
          snapshot,
          "replace_card",
          checkpoint
        )
      }
      if ([200740, 200750, 300317].includes(errorCode(error) ?? -1)) {
        const replaced = await replaceCard(ref, current.target, snapshot, checkpoint)
        return replaced.ref
      }
      throw error
    }
    const matchesDesired =
      pending.operation === desired.operation &&
      JSON.stringify(pending.body) === JSON.stringify(desired.body)
    const acknowledged: RunPresentationRef = {
      ...ref,
      opaqueState: {
        ...ref.opaqueState,
        lastAcknowledgedSequence: pending.sequence,
        presentedContent: matchesDesired
          ? operation === "replace_card"
            ? renderedContent(
                snapshot,
                options.webEntryBaseUrl,
                cotActive,
                presentation,
                workflowDisplay
              )
            : operation === "batch_update"
              ? {
                  ...previousContent,
                  replace_card: undefined,
                  ...Object.fromEntries(
                    batchElements.map(({ operation: part }) => [part, rendered[part]])
                  ),
                }
              : { ...previousContent, replace_card: undefined, [operation]: content }
          : undefined,
        ...(pending.operation === "replace_card"
          ? {
              presentedStatus: matchesDesired ? snapshot.status : undefined,
              presentedDedicatedApproval: matchesDesired
                ? hasDedicatedApprovalCard(snapshot)
                : undefined,
              presentedGraph: matchesDesired ? graphSignature(snapshot) : undefined,
              presentedWorkflowView: matchesDesired ? workflowDisplay.viewMode : undefined,
              presentedWorkflowDagKey: matchesDesired
                ? (workflowDisplay.dagImageKey ?? "")
                : undefined,
              presentedActivityCount: matchesDesired ? larkActivityCount(snapshot) : undefined,
              presentedTrimmed: matchesDesired
                ? cardNeedsTrimming(
                    snapshot,
                    options.webEntryBaseUrl,
                    cotActive,
                    presentation,
                    workflowDisplay
                  )
                : undefined,
              presentedCot: matchesDesired ? cotActive : undefined,
              presentedLayout: matchesDesired ? CARD_LAYOUT_VERSION : undefined,
              presentedPreferences: matchesDesired ? JSON.stringify(presentation) : undefined,
            }
          : {}),
        pendingMutation: undefined,
        hasActions: matchesDesired
          ? hasRenderedCardActions(snapshot, options.webEntryBaseUrl)
          : current.hasActions,
        hasSteerForm: matchesDesired
          ? snapshot.allowedActions.includes("steer")
          : current.hasSteerForm,
        presentedSteerRevision: matchesDesired
          ? snapshot.allowedActions.includes("steer")
            ? snapshot.revision
            : undefined
          : current.presentedSteerRevision,
      },
    }
    await checkpoint?.(acknowledged)
    if (!matchesDesired) {
      return mutate(acknowledged, snapshot, operation, checkpoint)
    }
    return acknowledged
  }

  return {
    capabilities: {
      topicIsolation: true,
      textStreaming: true,
      componentMutation: true,
      fullReplacement: true,
      messageEditing: true,
      appendFallback: true,
      interactiveControls: true,
      followUpBubbles: true,
    },
    async open(target, snapshot, options) {
      const provisional = await react(
        options?.previousRef ?? {},
        target,
        "Get",
        options?.checkpoint
      )
      if (!provisional?.opaqueState?.cardId) {
        const withCot = await maybeOpenCot(provisional, target, snapshot, options?.checkpoint)
        const withDag = await ensureWorkflowDagImage(withCot, snapshot, options?.checkpoint)
        return openCard(target, snapshot, options?.checkpoint, withDag)
      }
      if (provisional.platformMessageId) {
        const current = state(provisional)
        return ensureFollowUpControl(provisional, current.target, snapshot, options?.checkpoint)
      }
      const current = state(provisional)
      const platformMessageId = await sendCard(current.target, current.cardId, snapshot)
      const result: RunPresentationRef = {
        platformMessageId,
        opaqueState: provisional.opaqueState,
      }
      await options?.checkpoint?.(result)
      return ensureFollowUpControl(result, current.target, snapshot, options?.checkpoint)
    },
    async update(ref, snapshot, mutationOptions) {
      if (ref.opaqueState?.pendingReplacement) {
        const pending = ref.opaqueState.pendingReplacement as PendingCardReplacement
        const replaced = await replaceCard(
          ref,
          pending.target ?? state(ref).target,
          snapshot,
          mutationOptions?.checkpoint
        )
        ref = replaced.ref
        if (!replaced.resumedExistingCard) return ref
      }
      ref = await ensureFollowUpControl(
        ref,
        state(ref).target,
        snapshot,
        mutationOptions?.checkpoint
      )
      ref = await react(ref, state(ref).target, reactionFor(snapshot), mutationOptions?.checkpoint)
      ref = await syncCot(ref, snapshot, mutationOptions?.checkpoint)
      ref = await ensureWorkflowDagImage(ref, snapshot, mutationOptions?.checkpoint)
      const current = state(ref)
      const wfDisplay = workflowDisplayFor(ref, snapshot)
      if (
        // An element update must not undo the 30KB projection. Replace the
        // bounded card until it fits again, then restore the complete layout.
        ref.opaqueState?.presentedTrimmed === true ||
        cardNeedsTrimming(
          snapshot,
          options.webEntryBaseUrl,
          cotOpaqueState(ref)?.status === "active",
          presentation,
          wfDisplay
        ) ||
        ref.opaqueState?.presentedLayout !== CARD_LAYOUT_VERSION ||
        ref.opaqueState?.presentedPreferences !== JSON.stringify(presentation) ||
        current.hasActions !== hasRenderedCardActions(snapshot, options.webEntryBaseUrl) ||
        (ref.opaqueState?.hasSteerForm === true) !== snapshot.allowedActions.includes("steer") ||
        (snapshot.allowedActions.includes("steer") &&
          ref.opaqueState?.presentedSteerRevision !== snapshot.revision) ||
        ref.opaqueState?.presentedStatus !== snapshot.status ||
        (ref.opaqueState?.presentedDedicatedApproval === true) !==
          hasDedicatedApprovalCard(snapshot) ||
        (ref.opaqueState?.presentedGraph ?? "") !== graphSignature(snapshot) ||
        (ref.opaqueState?.presentedWorkflowView ?? "") !== (wfDisplay.viewMode ?? "") ||
        (ref.opaqueState?.presentedWorkflowDagKey ?? "") !== (wfDisplay.dagImageKey ?? "") ||
        (cotOpaqueState(ref)?.status !== "active" &&
          ref.opaqueState?.presentedActivityCount !== larkActivityCount(snapshot)) ||
        // A COT that just died mid-run means the card on screen has no
        // timeline panel — force a replace so the in-card timeline returns.
        (ref.opaqueState?.presentedCot === true) !== (cotOpaqueState(ref)?.status === "active")
      ) {
        return mutate(ref, snapshot, "replace_card", mutationOptions?.checkpoint)
      }
      if (current.pendingMutation) {
        // Resume the original operation first so a successfully replayed batch
        // retains its per-component acknowledgement cache across restarts.
        ref = await mutate(
          ref,
          snapshot,
          current.pendingMutation.operation,
          mutationOptions?.checkpoint
        )
      }
      if (["running", "queued"].includes(snapshot.status)) {
        // Streaming content requires its dedicated API. All other component
        // changes share one batch, sequenced after the stream acknowledgement.
        ref = await mutate(ref, snapshot, "stream_summary", mutationOptions?.checkpoint)
      }
      return mutate(ref, snapshot, "batch_update", mutationOptions?.checkpoint)
    },
    async finish(ref, snapshot, mutationOptions) {
      if (ref.opaqueState?.pendingReplacement) {
        const pending = ref.opaqueState.pendingReplacement as PendingCardReplacement
        const replaced = await replaceCard(
          ref,
          pending.target ?? state(ref).target,
          snapshot,
          mutationOptions?.checkpoint
        )
        ref = replaced.ref
        if (!replaced.resumedExistingCard) return ref
      }
      ref = await ensureFollowUpControl(
        ref,
        state(ref).target,
        snapshot,
        mutationOptions?.checkpoint
      )
      ref = await react(ref, state(ref).target, reactionFor(snapshot), mutationOptions?.checkpoint)
      ref = await syncCot(ref, snapshot, mutationOptions?.checkpoint)
      ref = await ensureWorkflowDagImage(ref, snapshot, mutationOptions?.checkpoint)
      return mutate(ref, snapshot, "replace_card", mutationOptions?.checkpoint)
    },
  }
}
