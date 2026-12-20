/**
 * Lightweight pure-TypeScript Mermaid flowchart/graph SVG renderer for Feishu
 * Card 2.0 `img` elements.
 *
 * Feishu Card 2.0 Markdown does not render fenced `mermaid` code blocks. This
 * module parses common `flowchart` / `graph` diagrams (`LR`, `RL`, `TD`, `TB`)
 * into clean horizontal/vertical topological SVG diagrams (matching our DAG
 * design vocabulary) and rasterizes them at 2× DPI via Browser/Tauri `<canvas>`.
 * Unsupported Mermaid syntax cleanly returns `null` so callers keep the
 * original fenced code block intact without broken images.
 */
import {
  computeWorkflowLayers,
  type WorkflowGraphNode,
} from "./run-presentation/workflow-dag-image"

export interface RenderedMermaidSvg {
  svg: string
  width: number
  height: number
  nodeCount: number
  edgeCount: number
}

interface ParsedNode {
  id: string
  label: string
  shape: "rect" | "round" | "diamond"
}

interface ParsedEdge {
  source: string
  target: string
  dashed: boolean
  label?: string
}

const HEADER_RE = /^\s*(?:flowchart|graph)\s+(LR|RL|TD|TB|BT)\b/i
const NODE_TOKEN_RE =
  /^([A-Za-z0-9_.-]+)\s*(?:\(\[([^\]]+)\]\)|\[([^\]]+)\]|\(([^)]+)\)|\{([^}]+)\})?/

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

function clampLabel(value: string, maxUnits: number): string {
  let units = 0
  let out = ""
  for (const ch of value.trim()) {
    const code = ch.codePointAt(0) ?? 0
    const weight = code > 0x2e7f ? 1.85 : 1
    if (units + weight > maxUnits) return `${out.trimEnd()}…`
    units += weight
    out += ch
  }
  return out
}

function parseNodeToken(raw: string): ParsedNode | null {
  const cleaned = raw.trim().replace(/^["']|["']$/g, "")
  const m = NODE_TOKEN_RE.exec(cleaned)
  if (!m) return null
  const id = m[1]!
  const shape: ParsedNode["shape"] = m[5] ? "diamond" : m[2] || m[4] ? "round" : "rect"
  const rawLabel = (m[2] ?? m[3] ?? m[4] ?? m[5] ?? id).trim().replace(/^["']|["']$/g, "")
  return { id, label: rawLabel || id, shape }
}

/**
 * Parse a common Mermaid `flowchart` / `graph` block and render a clean SVG.
 * Returns `null` when the syntax is unsupported or has fewer than 2 nodes.
 */
export function renderMermaidBlockSvg(code: string): RenderedMermaidSvg | null {
  const lines = code
    .split(/\r?\n/)
    .map((line) => line.replace(/%%.*$/, "").trim())
    .filter(Boolean)
  if (lines.length < 2) return null
  const header = HEADER_RE.exec(lines[0]!)
  if (!header) return null

  const nodes = new Map<string, ParsedNode>()
  const edges: ParsedEdge[] = []
  const ensureNode = (parsed: ParsedNode) => {
    const existing = nodes.get(parsed.id)
    if (!existing || (existing.label === existing.id && parsed.label !== parsed.id)) {
      nodes.set(parsed.id, parsed)
    }
  }

  for (const line of lines.slice(1)) {
    if (/^(?:subgraph|end|classDef|class|style|linkStyle|click)\b/i.test(line)) continue
    // Split chained arrows: `A[Start] -->|ok| B[Next] -.-> C[Done]`
    const edgeRe = /(-->|-.->|==>)(?:\|([^|]+)\|)?/g
    const matches = [...line.matchAll(edgeRe)]
    if (matches.length === 0) {
      const single = parseNodeToken(line)
      if (single) ensureNode(single)
      continue
    }
    let cursor = 0
    const segments: Array<{ raw: string; arrow?: string; label?: string }> = []
    for (const m of matches) {
      segments.push({ raw: line.slice(cursor, m.index).trim(), arrow: m[1], label: m[2]?.trim() })
      cursor = (m.index ?? 0) + m[0].length
    }
    segments.push({ raw: line.slice(cursor).trim() })
    for (let i = 0; i < segments.length - 1; i += 1) {
      const left = parseNodeToken(segments[i]!.raw)
      const right = parseNodeToken(segments[i + 1]!.raw)
      if (!left || !right) continue
      ensureNode(left)
      ensureNode(right)
      edges.push({
        source: left.id,
        target: right.id,
        dashed: segments[i]!.arrow === "-.->",
        ...(segments[i]!.label ? { label: segments[i]!.label } : {}),
      })
    }
  }

  if (nodes.size < 2 || nodes.size > 16 || edges.length === 0) return null

  const graphNodes: WorkflowGraphNode[] = [...nodes.values()].map((n) => ({
    id: n.id,
    title: n.label,
    status: "pending",
  }))
  const layers = computeWorkflowLayers(graphNodes, edges)

  const nodeW = 168
  const nodeH = 48
  const colGap = 54
  const rowGap = 18
  const padX = 22
  const padY = 22
  const maxRows = Math.max(1, ...layers.map((l) => l.length))
  const contentW = layers.length * nodeW + Math.max(0, layers.length - 1) * colGap
  const contentH = maxRows * nodeH + Math.max(0, maxRows - 1) * rowGap
  const width = Math.max(420, contentW + padX * 2)
  const height = contentH + padY * 2
  const startX = Math.round((width - contentW) / 2)

  const pos = new Map<string, { x: number; y: number }>()
  layers.forEach((layer, li) => {
    const colX = startX + li * (nodeW + colGap)
    const colH = layer.length * nodeH + Math.max(0, layer.length - 1) * rowGap
    const colTop = padY + Math.round((contentH - colH) / 2)
    layer.forEach((n, ri) => {
      pos.set(n.id, { x: colX, y: colTop + ri * (nodeH + rowGap) })
    })
  })

  const edgeSvg = edges
    .map((edge) => {
      const s = pos.get(edge.source)
      const t = pos.get(edge.target)
      if (!s || !t) return ""
      const x1 = s.x + nodeW
      const y1 = s.y + Math.round(nodeH / 2)
      const x2 = t.x - 4
      const y2 = t.y + Math.round(nodeH / 2)
      const dx = Math.max(22, Math.round(Math.abs(x2 - x1) * 0.5))
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`
      const midX = Math.round((x1 + x2) / 2)
      const midY = Math.round((y1 + y2) / 2) - 6
      return (
        `<path d="${d}" fill="none" stroke="#3370FF" stroke-width="1.8"${edge.dashed ? ' stroke-dasharray="5 4"' : ""} marker-end="url(#mm-arr)" />` +
        (edge.label
          ? `<text x="${midX}" y="${midY}" text-anchor="middle" font-size="10.5" fill="#475569">${escapeXml(clampLabel(edge.label, 10))}</text>`
          : "")
      )
    })
    .join("")

  const nodeSvg = [...nodes.values()]
    .map((node, idx) => {
      const p = pos.get(node.id)
      if (!p) return ""
      const rx = node.shape === "round" ? 22 : node.shape === "diamond" ? 6 : 9
      const fill = idx === 0 ? "#EFF6FF" : idx === nodes.size - 1 ? "#ECFDF3" : "#FFFFFF"
      const stroke = idx === 0 ? "#3370FF" : idx === nodes.size - 1 ? "#16A34A" : "#CBD5E1"
      return (
        `<g transform="translate(${p.x}, ${p.y})">` +
        `<rect width="${nodeW}" height="${nodeH}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="1.5" />` +
        `<text x="${Math.round(nodeW / 2)}" y="${Math.round(nodeH / 2) + 4}" text-anchor="middle" font-size="12.5" font-weight="600" fill="#0F172A">${escapeXml(clampLabel(node.label, 18))}</text>` +
        `</g>`
      )
    })
    .join("")

  const font =
    '-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif'
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family='${font}'>` +
    `<defs><marker id="mm-arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#3370FF" /></marker></defs>` +
    `<rect x="0.75" y="0.75" width="${width - 1.5}" height="${height - 1.5}" rx="10" fill="#F8FAFC" stroke="#E2E8F0" stroke-width="1.5" />` +
    edgeSvg +
    nodeSvg +
    `</svg>`

  return { svg, width, height, nodeCount: nodes.size, edgeCount: edges.length }
}

/** Rasterize a Mermaid SVG to a 2× PNG data URL when DOM `<canvas>` is available. */
export async function rasterizeMermaidSvgToPngDataUrl(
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
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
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
    img.src = url
  })
}
