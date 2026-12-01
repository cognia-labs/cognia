/**
 * Compact hierarchical ARIA YAML formatter and incremental diff builder for
 * `BrowserSnapshot` (Phase 2 agent perception upgrade).
 *
 * Pure and host-free so both the bundled `browser-tools` plugin and host
 * modules share identical formatting without duplicating serialization logic.
 */
import type { BrowserSnapshot, SnapshotNode } from "@cognia/plugin-contract/lib/browser/protocol"

const MAX_YAML_VALUE_CHARS = 80
const MAX_YAML_NAME_CHARS = 120
const MAX_DEPTH = 8

function clipText(value: string, max: number): string {
  const normalized = value.replace(/\s+/g, " ").trim()
  if (normalized.length <= max) return normalized
  return `${normalized.slice(0, max - 1)}…`
}

function formatNodeLine(node: SnapshotNode): string {
  const depth = Math.min(Math.max(Math.trunc(node.depth ?? 0), 0), MAX_DEPTH)
  const indent = "  ".repeat(depth + 1)
  const parts: string[] = [`${indent}- ${node.role || node.tag || "node"}`]
  const name = node.name ? clipText(node.name, MAX_YAML_NAME_CHARS) : ""
  if (name) parts.push(JSON.stringify(name))
  parts.push(`[ref=${node.ref}]`)
  if (node.secret) {
    parts.push("[secret]")
  } else if (typeof node.value === "string" && node.value.length > 0) {
    parts.push(`value=${JSON.stringify(clipText(node.value, MAX_YAML_VALUE_CHARS))}`)
  }
  if (node.state?.disabled) parts.push("disabled")
  if (node.state?.checked === true) parts.push("checked")
  else if (node.state?.checked === false) parts.push("unchecked")
  if (node.state?.expanded === true) parts.push("expanded")
  else if (node.state?.expanded === false) parts.push("collapsed")
  if (node.frame) parts.push("[frame]")
  return parts.join(" ")
}

function formatClippedFooter(snapshot: BrowserSnapshot): string | null {
  if (!snapshot.clipped || snapshot.clipped.total <= 0) return null
  const { above, below, total } = snapshot.clipped
  const sides: string[] = []
  if (above > 0) sides.push(`${above} above`)
  if (below > 0) sides.push(`${below} below`)
  const detail = sides.length > 0 ? sides.join(", ") : `${total} off-viewport`
  return `  # clipped: ${detail} (${total} total off-viewport)`
}

/** Format a full `BrowserSnapshot` into compact indented ARIA YAML. */
export function formatSnapshotYaml(snapshot: BrowserSnapshot): string {
  const lines: string[] = [
    `- page ${JSON.stringify(clipText(snapshot.title || "", MAX_YAML_NAME_CHARS))} (${snapshot.url || ""}) [gen=${snapshot.generation}]`,
  ]
  if (snapshot.blockedDomains && snapshot.blockedDomains.length > 0) {
    lines.push(`  # blocked: ${snapshot.blockedDomains.join(", ")}`)
  }
  for (const node of snapshot.nodes) {
    lines.push(formatNodeLine(node))
  }
  const clipped = formatClippedFooter(snapshot)
  if (clipped) lines.push(clipped)
  return lines.join("\n")
}

function nodeSignature(node: SnapshotNode): string {
  const role = node.role || node.tag || ""
  const name = clipText(node.name || "", MAX_YAML_NAME_CHARS)
  const tag = node.tag || ""
  const frame = node.frame ? "1" : "0"
  return `${role}\u0000${name}\u0000${tag}\u0000${frame}`
}

function nodeStateFingerprint(node: SnapshotNode): string {
  const val = node.secret ? "<secret>" : (node.value ?? "")
  const d = node.depth ?? 0
  const st = node.state
  return `${val}\u0000${d}\u0000${st?.disabled ? 1 : 0}\u0000${String(st?.checked)}\u0000${String(st?.expanded)}`
}

function indexByOccurrence(nodes: readonly SnapshotNode[]): Map<string, SnapshotNode> {
  const counts = new Map<string, number>()
  const indexed = new Map<string, SnapshotNode>()
  for (const node of nodes) {
    const base = nodeSignature(node)
    const occ = counts.get(base) ?? 0
    counts.set(base, occ + 1)
    indexed.set(`${base}\u0000${occ}`, node)
  }
  return indexed
}

export interface SnapshotDiffResult {
  changed: boolean
  full: boolean
  yaml: string
  added: number
  changedCount: number
  removed: number
  unchanged: number
}

/**
 * Produce a compact incremental YAML diff between `previous` and `current`.
 * Falls back to a full YAML snapshot when the page URL changed.
 */
export function diffSnapshotYaml(
  previous: BrowserSnapshot,
  current: BrowserSnapshot
): SnapshotDiffResult {
  if (previous.url !== current.url) {
    return {
      changed: true,
      full: true,
      yaml: formatSnapshotYaml(current),
      added: current.nodes.length,
      changedCount: 0,
      removed: previous.nodes.length,
      unchanged: 0,
    }
  }

  const prevMap = indexByOccurrence(previous.nodes)
  const currMap = indexByOccurrence(current.nodes)
  const addedLines: string[] = []
  const changedLines: string[] = []
  const removedLines: string[] = []
  let unchanged = 0

  for (const [key, node] of currMap) {
    const prior = prevMap.get(key)
    if (!prior) {
      addedLines.push(`+ ${formatNodeLine(node).trimStart()}`)
    } else if (nodeStateFingerprint(prior) !== nodeStateFingerprint(node)) {
      changedLines.push(`~ ${formatNodeLine(node).trimStart()}`)
    } else {
      unchanged += 1
    }
  }

  for (const [key, prior] of prevMap) {
    if (!currMap.has(key)) {
      const name = prior.name ? ` ${JSON.stringify(clipText(prior.name, MAX_YAML_NAME_CHARS))}` : ""
      removedLines.push(`- ${prior.role || prior.tag || "node"}${name}`)
    }
  }

  const prevClipped = formatClippedFooter(previous)
  const currClipped = formatClippedFooter(current)
  const titleChanged = (previous.title || "") !== (current.title || "")
  const changed =
    titleChanged ||
    addedLines.length > 0 ||
    changedLines.length > 0 ||
    removedLines.length > 0 ||
    prevClipped !== currClipped

  const header = `- diff (${current.url || ""}) [gen=${previous.generation}->${current.generation}]`
  if (!changed) {
    const suffix =
      previous.generation === current.generation
        ? `(unchanged: ${unchanged} nodes)`
        : `(unchanged: ${unchanged} nodes; refs shifted g${previous.generation} -> g${current.generation})`
    const lines = [`${header} ${suffix}`]
    if (currClipped) lines.push(currClipped)
    return {
      changed: false,
      full: false,
      yaml: lines.join("\n"),
      added: 0,
      changedCount: 0,
      removed: 0,
      unchanged,
    }
  }

  const lines: string[] = [header]
  if (titleChanged) {
    lines.push(`  ~ title ${JSON.stringify(clipText(current.title || "", MAX_YAML_NAME_CHARS))}`)
  }
  for (const line of addedLines) lines.push(`  ${line}`)
  for (const line of changedLines) lines.push(`  ${line}`)
  for (const line of removedLines) lines.push(`  ${line}`)
  if (unchanged > 0) {
    lines.push(
      `  # unchanged: ${unchanged} nodes (pass diff:false for full tree if you need an unchanged ref)`
    )
  }
  if (currClipped) lines.push(currClipped)
  return {
    changed: true,
    full: false,
    yaml: lines.join("\n"),
    added: addedLines.length,
    changedCount: changedLines.length,
    removed: removedLines.length,
    unchanged,
  }
}
