/**
 * Pure-TypeScript workflow DAG topology renderer for Feishu Card 2.0 `img`
 * elements.
 *
 * Produces a crisp horizontal left-to-right layered SVG diagram (Kahn
 * topological sort) and, in Browser/Tauri WebView runtimes, rasterizes it at
 * 2× DPI via HTML5 Canvas into a `data:image/png;base64,...` data URL ready for
 * Feishu `/im/v1/images` upload (`connectors_lark_upload_image`).
 */
import { resolveActivityI18n } from "@/lib/connectors/activity/i18n"
import { sanitizeActivityLabel } from "@/lib/execution/run-activity"
import type { RunProjectionSnapshot } from "@/types/execution/run"

export type WorkflowGraph = NonNullable<RunProjectionSnapshot["workflowGraph"]>
export type WorkflowGraphNode = WorkflowGraph["nodes"][number]

export interface RenderedWorkflowDagSvg {
  svg: string
  width: number
  height: number
  nodeCount: number
  edgeCount: number
  layerCount: number
}

/** Partition DAG nodes into topological layers via Kahn's algorithm. */
export function computeWorkflowLayers(
  nodes: WorkflowGraphNode[],
  edges: Array<{ source: string; target: string }>
): Array<WorkflowGraphNode[]> {
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const indegree = new Map<string, number>(nodes.map((node) => [node.id, 0]))
  const outgoing = new Map<string, string[]>(nodes.map((node) => [node.id, []]))
  for (const edge of edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target) || edge.source === edge.target) continue
    outgoing.get(edge.source)!.push(edge.target)
    indegree.set(edge.target, (indegree.get(edge.target) ?? 0) + 1)
  }
  const layers: Array<WorkflowGraphNode[]> = []
  const placed = new Set<string>()
  let frontier = nodes.filter((node) => (indegree.get(node.id) ?? 0) === 0)
  while (frontier.length > 0) {
    layers.push(frontier)
    const next: WorkflowGraphNode[] = []
    for (const node of frontier) {
      placed.add(node.id)
      for (const targetId of outgoing.get(node.id) ?? []) {
        const deg = (indegree.get(targetId) ?? 1) - 1
        indegree.set(targetId, deg)
        if (deg === 0 && !placed.has(targetId)) {
          const target = byId.get(targetId)
          if (target) next.push(target)
        }
      }
    }
    frontier = next
  }
  const remaining = nodes.filter((node) => !placed.has(node.id))
  if (remaining.length > 0) layers.push(remaining)
  return layers
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

/** CJK-aware visual width clamp so labels stay safely inside node cards. */
function clampDisplayText(text: string, maxUnits: number): string {
  let units = 0
  let result = ""
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    const weight = code > 0x2e7f ? 1.85 : 1
    if (units + weight > maxUnits) return `${result.trimEnd()}…`
    units += weight
    result += ch
  }
  return result
}

type VisualStatus = "completed" | "running" | "failed" | "blocked" | "pending" | "skipped"

function normalizeNodeStatus(status: WorkflowGraphNode["status"]): VisualStatus {
  if (status === "in_progress") return "running"
  if (
    status === "completed" ||
    status === "failed" ||
    status === "blocked" ||
    status === "skipped"
  ) {
    return status
  }
  return "pending"
}

const NODE_PALETTE: Record<
  VisualStatus,
  {
    fill: string
    border: string
    accent: string
    badgeBg: string
    badgeText: string
    glyph: string
  }
> = {
  completed: {
    fill: "#FFFFFF",
    border: "#86EFAC",
    accent: "#16A34A",
    badgeBg: "#DCFCE7",
    badgeText: "#15803D",
    glyph: "✓",
  },
  running: {
    fill: "#EFF6FF",
    border: "#3370FF",
    accent: "#3370FF",
    badgeBg: "#DBEAFE",
    badgeText: "#1D4ED8",
    glyph: "●",
  },
  failed: {
    fill: "#FEF2F2",
    border: "#F87171",
    accent: "#DC2626",
    badgeBg: "#FEE2E2",
    badgeText: "#B91C1C",
    glyph: "✕",
  },
  blocked: {
    fill: "#FFF7ED",
    border: "#FDBA74",
    accent: "#EA580C",
    badgeBg: "#FFEDD5",
    badgeText: "#C2410C",
    glyph: "!",
  },
  pending: {
    fill: "#FFFFFF",
    border: "#CBD5E1",
    accent: "#94A3B8",
    badgeBg: "#F1F5F9",
    badgeText: "#475569",
    glyph: "○",
  },
  skipped: {
    fill: "#F8FAFC",
    border: "#CBD5E1",
    accent: "#94A3B8",
    badgeBg: "#F1F5F9",
    badgeText: "#64748B",
    glyph: "–",
  },
}

const FONT_STACK =
  '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", sans-serif'

/**
 * Render a horizontal topological DAG SVG diagram suitable for rasterizing into
 * a crisp Feishu card `img` element.
 */
export type WorkflowDagTheme = "light" | "dark"

const DARK_NODE_PALETTE: Record<
  VisualStatus,
  {
    fill: string
    border: string
    accent: string
    badgeBg: string
    badgeText: string
    glyph: string
  }
> = {
  completed: {
    fill: "#1A2622",
    border: "#22C55E",
    accent: "#22C55E",
    badgeBg: "#14532D",
    badgeText: "#86EFAC",
    glyph: "✓",
  },
  running: {
    fill: "#1B263B",
    border: "#60A5FA",
    accent: "#60A5FA",
    badgeBg: "#1E3A8A",
    badgeText: "#BFDBFE",
    glyph: "●",
  },
  failed: {
    fill: "#2D1A1E",
    border: "#F87171",
    accent: "#F87171",
    badgeBg: "#7F1D1D",
    badgeText: "#FECACA",
    glyph: "✕",
  },
  blocked: {
    fill: "#2B2118",
    border: "#FB923C",
    accent: "#FB923C",
    badgeBg: "#7C2D12",
    badgeText: "#FED7AA",
    glyph: "!",
  },
  pending: {
    fill: "#1E2430",
    border: "#475569",
    accent: "#64748B",
    badgeBg: "#334155",
    badgeText: "#CBD5E1",
    glyph: "○",
  },
  skipped: {
    fill: "#1B202A",
    border: "#334155",
    accent: "#64748B",
    badgeBg: "#334155",
    badgeText: "#94A3B8",
    glyph: "–",
  },
}

export function renderWorkflowDagSvg(
  graph: WorkflowGraph,
  locale?: string,
  theme: WorkflowDagTheme = "light"
): RenderedWorkflowDagSvg {
  const isDark = theme === "dark"
  const palette = isDark ? DARK_NODE_PALETTE : NODE_PALETTE
  const bgFill = isDark ? "#161A22" : "#F8FAFC"
  const bgStroke = isDark ? "#2E3646" : "#E2E8F0"
  const inkTitle = isDark ? "#F1F5F9" : "#0F172A"
  const inkMuted = isDark ? "#94A3B8" : "#64748B"
  const zh = locale?.toLowerCase().startsWith("zh") === true
  const i18n = resolveActivityI18n(locale)
  const nodes = graph.nodes.slice(0, 16)
  const index = new Map(nodes.map((node, i) => [node.id, i + 1]))
  const edges = graph.edges
    .filter((edge) => index.has(edge.source) && index.has(edge.target))
    .slice(0, 32)
  const layers = computeWorkflowLayers(nodes, edges)

  const nodeW = 184
  const nodeH = 68
  const colGap = 54
  const rowGap = 18
  const padX = 24
  const headerH = 44
  const footerH = 38
  const maxLayerRows = Math.max(1, ...layers.map((layer) => layer.length))

  const contentW = layers.length * nodeW + Math.max(0, layers.length - 1) * colGap
  const contentH = maxLayerRows * nodeH + Math.max(0, maxLayerRows - 1) * rowGap
  const width = Math.max(460, contentW + padX * 2)
  const height = headerH + contentH + footerH + 16
  const startX = Math.round((width - contentW) / 2)

  interface Box {
    node: WorkflowGraphNode
    x: number
    y: number
    status: VisualStatus
    num: number
  }

  const boxes = new Map<string, Box>()
  const stageHeaders: string[] = []

  layers.forEach((layer, layerIndex) => {
    const colX = startX + layerIndex * (nodeW + colGap)
    const layerH = layer.length * nodeH + Math.max(0, layer.length - 1) * rowGap
    const colTop = headerH + Math.round((contentH - layerH) / 2)
    const stageText = zh
      ? `阶段 ${layerIndex + 1}${layer.length > 1 ? ` · 并行 ${layer.length}` : ""}`
      : `Stage ${layerIndex + 1}${layer.length > 1 ? ` · ${layer.length}x` : ""}`
    stageHeaders.push(
      `<text x="${colX + Math.round(nodeW / 2)}" y="27" text-anchor="middle" font-size="11" font-weight="600" fill="${inkMuted}">${escapeXml(stageText)}</text>`
    )
    layer.forEach((node, rowIndex) => {
      const y = colTop + rowIndex * (nodeH + rowGap)
      boxes.set(node.id, {
        node,
        x: colX,
        y,
        status: normalizeNodeStatus(node.status),
        num: index.get(node.id) ?? 0,
      })
    })
  })

  // Render smooth Bezier edges underneath nodes.
  const edgePaths: string[] = []
  for (const edge of edges) {
    const src = boxes.get(edge.source)
    const dst = boxes.get(edge.target)
    if (!src || !dst) continue
    const x1 = src.x + nodeW
    const y1 = src.y + Math.round(nodeH / 2)
    const x2 = dst.x - 4
    const y2 = dst.y + Math.round(nodeH / 2)
    const dx = Math.max(24, Math.round(Math.abs(x2 - x1) * 0.5))

    let stroke = "#CBD5E1"
    let strokeWidth = "1.8"
    let dash = ' stroke-dasharray="5 4"'
    let marker = "arrow-pending"
    if (src.status === "failed" || dst.status === "failed") {
      stroke = "#DC2626"
      strokeWidth = "2"
      dash = ""
      marker = "arrow-failed"
    } else if (src.status === "completed" && dst.status === "completed") {
      stroke = "#16A34A"
      strokeWidth = "2"
      dash = ""
      marker = "arrow-completed"
    } else if (src.status === "completed" && dst.status === "running") {
      stroke = "#3370FF"
      strokeWidth = "2.2"
      dash = ""
      marker = "arrow-running"
    } else if (src.status === "completed") {
      stroke = "#86EFAC"
      strokeWidth = "1.8"
      dash = ' stroke-dasharray="5 3"'
      marker = "arrow-completed"
    }

    const d =
      x2 >= x1
        ? `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
        : `M ${x1} ${y1} C ${x1 + 32} ${y1}, ${x2 - 32} ${y2}, ${x2} ${y2}`
    edgePaths.push(
      `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}"${dash} marker-end="url(#${marker})" />`
    )
  }

  // Render node cards.
  const nodeCards: string[] = []
  for (const box of boxes.values()) {
    const pal = palette[box.status]
    const rawTitle = sanitizeActivityLabel(
      box.node.title,
      i18n.milestoneStatus(box.node.status)
    ).replace(/<at\b/gi, "<\u200Bat")
    const title = clampDisplayText(rawTitle, 15)
    const statusLabel = i18n.activityStatus(box.status)
    const elapsed =
      box.node.startedAt !== undefined &&
      box.node.completedAt !== undefined &&
      Number.isFinite(box.node.startedAt) &&
      Number.isFinite(box.node.completedAt) &&
      box.node.completedAt >= box.node.startedAt
        ? i18n.elapsed(Math.round((box.node.completedAt - box.node.startedAt) / 100) / 10)
        : undefined
    const metaRight = elapsed ? escapeXml(elapsed) : ""
    const badgeW = Math.min(72, Math.max(44, statusLabel.length * (zh ? 13 : 7) + 14))

    nodeCards.push(
      `<g transform="translate(${box.x}, ${box.y})">` +
        `<rect width="${nodeW}" height="${nodeH}" rx="10" fill="${pal.fill}" stroke="${pal.border}" stroke-width="${box.status === "running" ? "2" : "1.4"}" filter="url(#card-shadow)" />` +
        `<rect x="2" y="11" width="3.5" height="${nodeH - 22}" rx="1.75" fill="${pal.accent}" />` +
        `<circle cx="20" cy="24" r="9" fill="${pal.badgeBg}" />` +
        `<text x="20" y="28" text-anchor="middle" font-size="11" font-weight="700" fill="${pal.badgeText}">${escapeXml(pal.glyph)}</text>` +
        `<text x="35" y="28" font-size="13" font-weight="600" fill="${inkTitle}">${escapeXml(title)}</text>` +
        `<text x="14" y="53" font-size="11" font-weight="500" fill="${inkMuted}">#${box.num}</text>` +
        `<rect x="34" y="40" width="${badgeW}" height="18" rx="9" fill="${pal.badgeBg}" />` +
        `<text x="${34 + Math.round(badgeW / 2)}" y="52.5" text-anchor="middle" font-size="10.5" font-weight="600" fill="${pal.badgeText}">${escapeXml(statusLabel)}</text>` +
        (metaRight
          ? `<text x="${nodeW - 12}" y="53" text-anchor="end" font-size="11" font-weight="500" fill="${inkMuted}">${metaRight}</text>`
          : "") +
        `</g>`
    )
  }

  // Legend & summary footer.
  const footerY = height - 16
  const legendItems = [
    { color: "#16A34A", label: zh ? "已完成" : "Done" },
    { color: "#3370FF", label: zh ? "进行中" : "Running" },
    { color: "#94A3B8", label: zh ? "等待中" : "Pending" },
    { color: "#DC2626", label: zh ? "失败" : "Failed" },
  ]
  const legendSvg = legendItems
    .map((item, idx) => {
      const lx = padX + idx * (zh ? 72 : 76)
      return `<circle cx="${lx + 5}" cy="${footerY - 4}" r="4" fill="${item.color}" /><text x="${lx + 14}" y="${footerY}" font-size="11" fill="${inkMuted}">${escapeXml(item.label)}</text>`
    })
    .join("")
  const totalNodes = graph.nodes.length
  const countSummary = zh
    ? totalNodes > nodes.length
      ? `显示 ${nodes.length} / 共 ${totalNodes} 节点 · ${edges.length} 连线`
      : `${nodes.length} 节点 · ${edges.length} 连线`
    : totalNodes > nodes.length
      ? `Showing ${nodes.length} of ${totalNodes} nodes · ${edges.length} edges`
      : `${nodes.length} nodes · ${edges.length} edges`

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family='${FONT_STACK}'>` +
    `<defs>` +
    `<filter id="card-shadow" x="-6%" y="-10%" width="112%" height="130%">` +
    `<feDropShadow dx="0" dy="1.5" stdDeviation="2.5" flood-color="#0F172A" flood-opacity="0.06" />` +
    `</filter>` +
    `<marker id="arrow-completed" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#16A34A" /></marker>` +
    `<marker id="arrow-running" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#3370FF" /></marker>` +
    `<marker id="arrow-failed" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#DC2626" /></marker>` +
    `<marker id="arrow-pending" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#CBD5E1" /></marker>` +
    `</defs>` +
    `<rect x="0.75" y="0.75" width="${width - 1.5}" height="${height - 1.5}" rx="12" fill="${bgFill}" stroke="${bgStroke}" stroke-width="1.5" />` +
    `<line x1="${padX}" y1="${height - footerH}" x2="${width - padX}" y2="${height - footerH}" stroke="${bgStroke}" stroke-width="1" />` +
    stageHeaders.join("") +
    edgePaths.join("") +
    nodeCards.join("") +
    legendSvg +
    `<text x="${width - padX}" y="${footerY}" text-anchor="end" font-size="11" font-weight="500" fill="${inkMuted}">${escapeXml(countSummary)}</text>` +
    `</svg>`

  return {
    svg,
    width,
    height,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    layerCount: layers.length,
  }
}

/**
 * Rasterize a rendered workflow DAG SVG to a 2× DPI PNG data URL using native
 * Browser/Tauri WebView `<canvas>`. Returns `undefined` when DOM canvas
 * primitives are unavailable (for example, in pure Node tests).
 */
export async function rasterizeWorkflowDagSvgToPngDataUrl(
  svg: string,
  width: number,
  height: number,
  scale = 2
): Promise<string | undefined> {
  if (typeof document === "undefined" || typeof Image === "undefined") return undefined
  const canvas = document.createElement("canvas")
  canvas.width = Math.round(width * scale)
  canvas.height = Math.round(height * scale)
  const ctx = canvas.getContext("2d")
  if (!ctx) return undefined

  const svgDataUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  return await new Promise<string | undefined>((resolve) => {
    const img = new Image()
    img.onload = () => {
      try {
        ctx.scale(scale, scale)
        ctx.drawImage(img, 0, 0, width, height)
        resolve(canvas.toDataURL("image/png"))
      } catch {
        resolve(undefined)
      }
    }
    img.onerror = () => resolve(undefined)
    img.src = svgDataUrl
  })
}

export async function renderWorkflowDagPngDataUrl(
  graph: WorkflowGraph,
  locale?: string
): Promise<string | undefined> {
  if (!graph.nodes.length) return undefined
  const rendered = renderWorkflowDagSvg(graph, locale)
  return rasterizeWorkflowDagSvgToPngDataUrl(rendered.svg, rendered.width, rendered.height)
}
