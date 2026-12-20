import React from "react"
import { Box, Text } from "ink"
import { useModalInput } from "../../input/input-router"
import { isMouseSequence } from "../../input/mouse"
import { multiLinePasteText, singleLinePasteText } from "../../input/use-text-input-keys"

import { buildA2UIRows, buildA2UISubmitData, type A2UIRow } from "../../a2ui/surface-model"
import type { TuiA2UISurface } from "../../a2ui/surface"
import { useTheme } from "../../theme/context"
import { useScreenReader } from "../../render/context"
import { windowByWrappedRows } from "../overlay-layout"
import { contentRows } from "../../layout/terminal-layout"

export interface TuiA2UIAction {
  action: string
  componentId: string
  data: Record<string, unknown>
}

function optionsFor(row: A2UIRow): unknown[] {
  const source = row.component === "Tabs" ? row.node.tabs : (row.node.options ?? row.node.items)
  if (!Array.isArray(source)) return []
  return source.map((option) => {
    if (!option || typeof option !== "object") return option
    const record = option as Record<string, unknown>
    return record.value ?? record.id ?? record.label ?? record.title
  })
}

function roundToStep(value: number, step: number): number {
  const text = String(step)
  const decimals = text.includes(".") ? text.split(".")[1]!.length : 0
  return decimals > 0 ? Number(value.toFixed(Math.min(decimals + 2, 10))) : value
}

function nextControlValue(
  row: A2UIRow,
  direction: 1 | -1 = 1,
  options: { clampSlider?: boolean } = {}
): unknown {
  switch (row.component) {
    case "Checkbox":
    case "Radio":
    case "Toggle":
      return !Boolean(row.value)
    case "Slider": {
      const rawMin = Number(row.node.min ?? 0)
      const rawMax = Number(row.node.max ?? 100)
      const min = Number.isFinite(rawMin) ? rawMin : 0
      const max = Number.isFinite(rawMax) && rawMax >= min ? rawMax : min + 100
      const rawStep = Number(row.node.step ?? 1)
      const step = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 1
      const rawCurrent = Number(row.value ?? min)
      const current = Number.isFinite(rawCurrent) ? rawCurrent : min
      const next = roundToStep(current + step * direction, step)
      const eps = step * 1e-9
      if (options.clampSlider) {
        if (next > max - eps) return max
        if (next < min + eps) return min
        return next
      }
      if (next > max + eps) return min
      if (next < min - eps) return max
      return Math.max(min, Math.min(max, next))
    }
    case "Select":
    case "RadioGroup":
    case "Tabs":
    case "Accordion": {
      const options = optionsFor(row)
      if (options.length === 0) return row.value
      const index = options.findIndex((option) => Object.is(option, row.value))
      return options[(index + direction + options.length) % options.length]
    }
    default:
      return row.value
  }
}

function isFocusableRow(row: A2UIRow): boolean {
  return row.kind === "control" && !row.disabled
}

function nextFocusableIndex(rows: A2UIRow[], current: number, delta: 1 | -1): number {
  if (rows.length === 0) return 0
  const hasAnyFocusable = rows.some(isFocusableRow)
  if (!hasAnyFocusable) return Math.max(0, Math.min(rows.length - 1, current + delta))
  let pos = current + delta
  while (pos >= 0 && pos < rows.length) {
    if (isFocusableRow(rows[pos])) return pos
    pos += delta
  }
  return current
}

export function A2UISurfaceOverlay({
  surface,
  maxRows = 8,
  columns = 80,
  onSubmit,
  onRaw,
  onClose,
}: {
  surface: TuiA2UISurface
  maxRows?: number
  columns?: number
  onSubmit: (action: TuiA2UIAction) => void
  onRaw: (body: string) => void
  onClose: () => void
}) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const [values, setValues] = React.useState<Record<string, unknown>>({})
  const rows = React.useMemo(() => buildA2UIRows(surface, values), [surface, values])
  const [index, setIndex] = React.useState(() => {
    const first = rows.findIndex(isFocusableRow)
    return first >= 0 ? first : 0
  })
  const [confirming, setConfirming] = React.useState<string | null>(null)
  const [validationError, setValidationError] = React.useState<string | null>(null)
  const safeIndex = Math.max(0, Math.min(index, Math.max(0, rows.length - 1)))
  const selected = rows[safeIndex]
  const rowLabels = React.useMemo(() => rows.map((row) => row.text), [rows])
  const window = windowByWrappedRows(
    rowLabels,
    safeIndex,
    Math.max(1, contentRows(maxRows, 4)),
    Math.max(20, columns - 6)
  )

  useModalInput(
    (input, key) => {
      const isEditing =
        selected?.kind === "control" && Boolean(selected.editable) && !selected.disabled
      if (key.escape || (!isEditing && input === "q")) {
        if (confirming) return setConfirming(null)
        return onClose()
      }
      if (!isEditing && input === "r") return onRaw(JSON.stringify(surface, null, 2))
      if (key.upArrow || (key.tab && key.shift)) {
        setConfirming(null)
        setValidationError(null)
        return setIndex((value) => nextFocusableIndex(rows, value, -1))
      }
      if (key.downArrow || key.tab) {
        setConfirming(null)
        setValidationError(null)
        return setIndex((value) => nextFocusableIndex(rows, value, 1))
      }
      if (!selected || selected.kind !== "control" || selected.disabled) return
      if (selected.editable) {
        if (key.backspace || key.delete) {
          setValidationError(null)
          return setValues((current) => ({
            ...current,
            [selected.id]: String(current[selected.id] ?? selected.value ?? "").slice(0, -1),
          }))
        }
        if (key.return) {
          if (selected.component === "TextArea") {
            setValidationError(null)
            return setValues((current) => ({
              ...current,
              [selected.id]: String(current[selected.id] ?? selected.value ?? "") + "\n",
            }))
          }
          return
        }
        if (input && !key.ctrl && !key.meta && !isMouseSequence(input)) {
          setValidationError(null)
          return setValues((current) => ({
            ...current,
            [selected.id]: String(current[selected.id] ?? selected.value ?? "") + input,
          }))
        }
        return
      }
      if (selected.component === "Slider" && (key.leftArrow || key.rightArrow)) {
        setValidationError(null)
        return setValues((current) => ({
          ...current,
          [selected.id]: nextControlValue(selected, key.leftArrow ? -1 : 1, { clampSlider: true }),
        }))
      }
      if (!key.return && input !== " ") return
      if (selected.component === "Button") {
        const action = selected.action ?? selected.id
        // Do not block dismiss/cancel/back/reset buttons on required-field checks.
        const isDismissAction = /^(cancel|back|reset|close|dismiss)$/i.test(action)
        if (!isDismissAction) {
          const missing = rows.find(
            (r) =>
              r.kind === "control" &&
              r.required &&
              !r.disabled &&
              (r.value === undefined ||
                r.value === null ||
                (typeof r.value === "string" && r.value.trim() === "") ||
                r.value === false)
          )
          if (missing) {
            setValidationError(`Required field missing: ${missing.id}`)
            return
          }
        }
        if (selected.destructive && confirming !== selected.id) {
          return setConfirming(selected.id)
        }
        setConfirming(null)
        setValidationError(null)
        return onSubmit({
          action,
          componentId: selected.id,
          data: buildA2UISubmitData(surface, values),
        })
      }
      setValidationError(null)
      if (selected.component === "Radio") {
        // Radio mutual exclusion within the same `radioGroup`.
        setValues((current) => {
          const next: Record<string, unknown> = { ...current }
          for (const sibling of rows) {
            if (sibling.component === "Radio" && sibling.radioGroup === selected.radioGroup) {
              next[sibling.id] = sibling.id === selected.id
            }
          }
          return next
        })
        return
      }
      setValues((current) => ({ ...current, [selected.id]: nextControlValue(selected) }))
    },
    {
      // Pasted text goes into the focused editable control only (a TextArea keeps
      // its line breaks); buttons and choices never act on a paste.
      onPaste: (text) => {
        if (!selected || selected.kind !== "control" || selected.disabled || !selected.editable)
          return
        const insert =
          selected.component === "TextArea" ? multiLinePasteText(text) : singleLinePasteText(text)
        if (!insert) return
        setValidationError(null)
        setValues((current) => ({
          ...current,
          [selected.id]: String(current[selected.id] ?? selected.value ?? "") + insert,
        }))
      },
    }
  )

  return (
    <Box
      flexDirection="column"
      borderStyle={screenReader ? undefined : "round"}
      borderColor={theme.accent}
      paddingX={1}
    >
      <Text color={theme.accent} bold>
        A2UI · {surface.surfaceId}
      </Text>
      {window.above > 0 ? <Text color={theme.muted}>{`↑ ${window.above} more`}</Text> : null}
      {rows.slice(window.start, window.start + window.count).map((row, offset) => {
        const rowIndex = window.start + offset
        const active = rowIndex === safeIndex
        return (
          <Text
            key={row.id}
            color={
              row.disabled
                ? theme.muted
                : row.kind === "fallback"
                  ? theme.warning
                  : active
                    ? theme.accent
                    : undefined
            }
            dimColor={row.disabled}
            bold={active && row.kind === "control" && !row.disabled}
          >
            {active ? "› " : "  "}
            {row.text}
          </Text>
        )
      })}
      {window.below > 0 ? <Text color={theme.muted}>{`↓ ${window.below} more`}</Text> : null}
      {validationError ? (
        <Text color={theme.danger} bold>
          {validationError}
        </Text>
      ) : confirming ? (
        <Text color={theme.danger} bold>
          Confirm destructive action · Enter confirm · Esc cancel
        </Text>
      ) : (
        <Text color={theme.muted} dimColor>
          ↑/↓ focus · type/edit · Enter/Space change or submit · r raw data · q/Esc close
        </Text>
      )}
    </Box>
  )
}
