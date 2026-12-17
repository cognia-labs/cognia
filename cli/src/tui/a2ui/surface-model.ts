/**
 * Flattened row model and data-binding helpers for rendering A2UI interactive
 * component trees inside the terminal UI (TUI).
 */

import { applyA2UIComputedFields, isComputedTargetPath } from "@cognia/a2ui-core/computed"
import { getValueByPath, setValueByPath } from "@cognia/a2ui-core/data-model"
import { sanitizeTerminalText } from "../render/terminal-block"
import { isRecord, type TuiA2UINode, type TuiA2UISurface } from "./surface"

/** Rendering category for one flattened A2UI row in the TUI. */
export type A2UIRowKind = "display" | "control" | "fallback"

/** One flattened display or interactive control row projected from an A2UI node tree. */
export interface A2UIRow {
  id: string
  component: string
  kind: A2UIRowKind
  text: string
  value?: unknown
  action?: string
  editable?: boolean
  destructive?: boolean
  disabled?: boolean
  required?: boolean
  /** Indentation depth for nested Tabs / Accordion children. */
  depth?: number
  /** Radio button group key for mutual exclusion. */
  radioGroup?: string
  node: TuiA2UINode
}

const CONTROLS = new Set([
  "Button",
  "TextField",
  "TextArea",
  "Select",
  "Checkbox",
  "Radio",
  "RadioGroup",
  "Toggle",
  "Slider",
  "DatePicker",
  "TimePicker",
  "DateTimePicker",
  "Tabs",
  "Accordion",
])

const LAYOUT = new Set(["Card", "Row", "Column", "List", "Dialog"])
const DISPLAY = new Set([
  "Text",
  "Table",
  "Divider",
  "Spacer",
  "Badge",
  "Alert",
  "Link",
  "Icon",
  "Progress",
  "Image",
  "Chart",
])

function label(node: TuiA2UINode): string {
  for (const field of ["label", "text", "title", "message", "name", "description"]) {
    const value = node[field]
    if (typeof value === "string" && value) return sanitizeTerminalText(value)
  }
  return node.component
}

function resolveValue(value: unknown, model: Record<string, unknown>): unknown {
  return isRecord(value) && typeof value.path === "string"
    ? getValueByPath(model, value.path)
    : value
}

function concise(value: unknown): string {
  if (typeof value === "string") return sanitizeTerminalText(value)
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (value === undefined || value === null) return ""
  try {
    return sanitizeTerminalText(JSON.stringify(value))
  } catch {
    return "[unavailable]"
  }
}

export function isDestructiveA2UIAction(node: { [key: string]: unknown }): boolean {
  return (
    node.variant === "destructive" ||
    (typeof node.action === "string" &&
      /(?:delete|remove|destroy|erase|revoke|reset)/i.test(node.action))
  )
}

function displayText(node: TuiA2UINode, model: Record<string, unknown>): string {
  switch (node.component) {
    case "Divider":
      return typeof node.text === "string" ? `── ${sanitizeTerminalText(node.text)} ──` : "────────"
    case "Spacer":
      return "↕ spacer"
    case "Link":
      return `${label(node)}${typeof node.href === "string" ? ` · ${sanitizeTerminalText(node.href)}` : ""}`
    case "Image":
      return `Image · ${typeof node.alt === "string" ? sanitizeTerminalText(node.alt) : "preview unavailable"} · remote content is not fetched automatically`
    case "Progress": {
      const rawVal = Number(resolveValue(node.value, model) ?? 0)
      const rawMax = Number(node.max ?? 100)
      const value = Number.isFinite(rawVal) ? rawVal : 0
      const max = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 100
      const ratio = Math.max(0, Math.min(1, value / max))
      const filled = Math.round(ratio * 10)
      return `${label(node)} [${"█".repeat(filled)}${"░".repeat(10 - filled)}] ${Math.round(ratio * 100)}%`
    }
    case "Table": {
      const columns = Array.isArray(node.columns) ? node.columns : []
      const data = resolveValue(node.data, model)
      const headers = columns.map((column) => (isRecord(column) ? concise(column.header) : ""))
      const rows = Array.isArray(data)
        ? data.map((row) =>
            columns
              .map((column) => {
                const key = isRecord(column) ? column.key : undefined
                return typeof key === "string" && isRecord(row) ? concise(row[key]) : ""
              })
              .join(" │ ")
          )
        : []
      return [label(node), headers.join(" │ "), ...rows].filter(Boolean).join("\n")
    }
    case "Chart": {
      const data = resolveValue(node.data, model)
      const items = Array.isArray(data) ? data : []
      const numericValues = items.map((point) => {
        if (!isRecord(point)) return 0
        const v = Number(point.value ?? 0)
        return Number.isFinite(v) ? v : 0
      })
      const maxAbs = numericValues.reduce((m, v) => Math.max(m, Math.abs(v)), 0)
      const rows = items.map((point, idx) => {
        if (!isRecord(point)) return concise(point)
        const name = concise(point.name)
        const value = numericValues[idx]
        const bars =
          maxAbs > 0 ? Math.max(0, Math.min(20, Math.round((Math.abs(value) / maxAbs) * 20))) : 0
        const sign = value < 0 ? "-" : ""
        return `${name}: ${sign}${"▇".repeat(bars)} ${value}`
      })
      return [`Chart · ${label(node)}`, ...rows, "Accessible data table included above"].join("\n")
    }
    default:
      return `${label(node)}${node.value !== undefined ? ` · ${concise(resolveValue(node.value, model))}` : ""}`
  }
}

function controlText(node: TuiA2UINode, value: unknown): string {
  const name = label(node)
  switch (node.component) {
    case "Button":
      return `[ ${name} ]`
    case "Checkbox":
    case "Toggle":
    case "Radio":
      return `${value ? "☑" : "☐"} ${name}`
    case "Slider":
      return `${name}: ${concise(value)} (${concise(node.min ?? 0)}–${concise(node.max ?? 100)})`
    case "Select":
    case "RadioGroup":
    case "Tabs":
    case "Accordion":
      return `${name}: ${concise(value)} · enter to change`
    default:
      return `${name}: ${concise(value)}█`
  }
}

/**
 * The data model as the overlay shows it: each local edit written to the path
 * its control binds (`value` / `checked` / `pressed` as `{ path }`), then the
 * surface's computed declarations recomputed over the result, so a total bound
 * to `/total` follows the quantity being typed (ADR-0240).
 */
export function effectiveA2UIModel(
  surface: TuiA2UISurface,
  localValues: Record<string, unknown>
): Record<string, unknown> {
  let model = surface.dataModel
  for (const [id, value] of Object.entries(localValues)) {
    const node = surface.components[id]
    const binding = node ? (node.value ?? node.checked ?? node.pressed) : undefined
    const path =
      binding && typeof binding === "object" ? (binding as { path?: unknown }).path : undefined
    if (typeof path === "string" && isComputedTargetPath(path)) {
      model = setValueByPath(model, path, value)
    }
  }
  return applyA2UIComputedFields(model, surface.computed)
}

function containerChildIds(node: TuiA2UINode, activeValue: unknown): string[] {
  const out: string[] = []
  if (node.component === "Tabs" && Array.isArray(node.tabs) && node.tabs.length > 0) {
    const tabs = node.tabs.filter(isRecord)
    const active =
      tabs.find((t) => Object.is(t.value ?? t.id ?? t.label ?? t.title, activeValue)) ?? tabs[0]
    if (active && Array.isArray(active.children)) {
      for (const child of active.children) if (typeof child === "string") out.push(child)
    }
  } else if (node.component === "Accordion" && Array.isArray(node.items) && node.items.length > 0) {
    const items = node.items.filter(isRecord)
    const expanded = items.filter((item) => {
      const key = item.value ?? item.id ?? item.label ?? item.title
      return activeValue !== undefined
        ? Object.is(key, activeValue)
        : Boolean(item.expanded ?? item.open)
    })
    const chosen = expanded.length > 0 ? expanded : [items[0]]
    for (const item of chosen) {
      if (Array.isArray(item.children)) {
        for (const child of item.children) if (typeof child === "string") out.push(child)
      }
    }
  }
  return out
}

export function buildA2UIRows(
  surface: TuiA2UISurface,
  localValues: Record<string, unknown>
): A2UIRow[] {
  const model = effectiveA2UIModel(surface, localValues)
  const rows: A2UIRow[] = []
  const visited = new Set<string>()
  const walk = (id: string, depth: number) => {
    if (visited.has(id)) return
    visited.add(id)
    const node = surface.components[id]
    if (!node) return
    const local = localValues[id]
    let value = local ?? resolveValue(node.value ?? node.checked ?? node.pressed, model)
    // Default Tabs / Accordion to first tab/item when no explicit value is bound.
    if (
      value === undefined &&
      node.component === "Tabs" &&
      Array.isArray(node.tabs) &&
      node.tabs[0] &&
      typeof node.tabs[0] === "object"
    ) {
      const first = node.tabs[0] as Record<string, unknown>
      value = first.value ?? first.id ?? first.label ?? first.title
    }
    if (
      value === undefined &&
      node.component === "Accordion" &&
      Array.isArray(node.items) &&
      node.items[0] &&
      typeof node.items[0] === "object"
    ) {
      const first = node.items[0] as Record<string, unknown>
      value = first.value ?? first.id ?? first.label ?? first.title
    }
    const indent = depth > 0 ? "  ".repeat(depth) : ""
    const disabled = node.disabled === true
    const required = node.required === true
    if (CONTROLS.has(node.component)) {
      const radioGroup =
        node.component === "Radio"
          ? typeof node.name === "string"
            ? node.name
            : typeof node.group === "string"
              ? node.group
              : "default"
          : undefined
      const suffix = `${required ? " *" : ""}${disabled ? " (disabled)" : ""}`
      rows.push({
        id,
        component: node.component,
        kind: "control",
        text: `${indent}${controlText(node, value)}${suffix}`,
        value,
        ...(depth > 0 ? { depth } : {}),
        ...(disabled ? { disabled: true } : {}),
        ...(required ? { required: true } : {}),
        ...(radioGroup ? { radioGroup } : {}),
        ...(typeof node.action === "string" ? { action: node.action } : {}),
        ...(["TextField", "TextArea", "DatePicker", "TimePicker", "DateTimePicker"].includes(
          node.component
        )
          ? { editable: true }
          : {}),
        ...(isDestructiveA2UIAction(node) ? { destructive: true } : {}),
        node,
      })
    } else if (DISPLAY.has(node.component) || LAYOUT.has(node.component)) {
      rows.push({
        id,
        component: node.component,
        kind: "display",
        text: displayText(node, model)
          .split("\n")
          .map((line) => `${indent}${line}`)
          .join("\n"),
        ...(depth > 0 ? { depth } : {}),
        node,
      })
    } else {
      const fallback = [node.fallbackText, node.fallbackContent, node.description].find(
        (item): item is string => typeof item === "string" && item.length > 0
      )
      rows.push({
        id,
        component: node.component,
        kind: "fallback",
        text: `${indent}${node.component}: ${sanitizeTerminalText(fallback ?? "No native terminal renderer")} · structured summary available · r raw data`,
        ...(depth > 0 ? { depth } : {}),
        node,
      })
    }
    // Recurse into active Tabs / expanded Accordion children.
    const nested = containerChildIds(node, value)
    for (const child of nested) walk(child, depth + 1)
    for (const field of [node.children, node.footer, node.actions]) {
      if (Array.isArray(field))
        for (const child of field) if (typeof child === "string") walk(child, depth)
    }
  }
  walk(surface.rootId, 0)
  return rows
}

/**
 * Collect the complete submitted payload for an A2UI surface: every control's
 * resolved default/bound value, every local edit, AND the full recomputed
 * `effectiveA2UIModel` (prefilled defaults + ADR-0240 computed fields, P34).
 */
export function buildA2UISubmitData(
  surface: TuiA2UISurface,
  localValues: Record<string, unknown>
): Record<string, unknown> {
  const model = effectiveA2UIModel(surface, localValues)
  const mergedValues: Record<string, unknown> = {}
  // Collect default/resolved values across ALL controls in the surface (not
  // only the currently visible Tab/Accordion branch) so inactive-tab defaults
  // are never lost on submit.
  for (const [id, node] of Object.entries(surface.components)) {
    if (!CONTROLS.has(node.component) || node.component === "Button") continue
    const val = localValues[id] ?? resolveValue(node.value ?? node.checked ?? node.pressed, model)
    if (val !== undefined) mergedValues[id] = val
  }
  const rows = buildA2UIRows(surface, localValues)
  for (const row of rows) {
    if (row.kind === "control" && row.component !== "Button" && row.value !== undefined) {
      mergedValues[row.id] = row.value
    }
  }
  for (const [k, v] of Object.entries(localValues)) mergedValues[k] = v
  return { values: mergedValues, model }
}
