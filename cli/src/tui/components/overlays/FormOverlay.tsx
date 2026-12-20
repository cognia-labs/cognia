/**
 * Guided argument-form overlay. Thin — all state transitions delegate to the
 * pure machine in `../../state/form.ts`. Drives one field at a time: free-text
 * fields edit inline, `enum` fields cycle with ←/→, `boolean` fields toggle with
 * space. Tab/↑/↓ move between fields, Enter submits, Esc cancels.
 */
import React from "react"
import { Box, Text } from "ink"
import { useModalInput } from "../../input/input-router"
import { singleLinePasteText } from "../../input/use-text-input-keys"

import {
  formEditField,
  formNextField,
  formPrevField,
  formSetValue,
  type FormFieldState,
  type FormOverlayState,
} from "../../state/form"
import { isMouseSequence } from "../../input/mouse"
import { nextGraphemeBoundary } from "../../text/graphemes"
import { useCliTranslations } from "../../i18n"
import { useTheme } from "../../theme/context"
import { windowListWithinRows } from "../list-window"
import { OverlayFooter } from "../OverlayFooter"
import { contentRows } from "../../layout/terminal-layout"

export interface FormOverlayProps {
  form: FormOverlayState
  onUpdate: (form: FormOverlayState) => void
  onSubmit: () => void
  onCancel: () => void
  maxRows?: number
}

function renderEditableField(
  field: FormFieldState,
  active: boolean,
  accent: string,
  muted: string
) {
  if (!active) {
    return <Text color={muted}>{field.value || field.spec.placeholder || ""}</Text>
  }
  const value = field.value
  const cursor = Math.max(0, Math.min(field.cursor ?? value.length, value.length))
  if (value.length === 0) {
    return (
      <Text>
        <Text color={accent}>▏</Text>
        {field.spec.placeholder ? (
          <Text color={muted} dimColor>
            {field.spec.placeholder}
          </Text>
        ) : null}
      </Text>
    )
  }
  const before = value.slice(0, cursor)
  if (cursor >= value.length) {
    return (
      <Text>
        <Text>{before}</Text>
        <Text color={accent}>▏</Text>
      </Text>
    )
  }
  const end = nextGraphemeBoundary(value, cursor)
  return (
    <Text>
      <Text>{before}</Text>
      <Text inverse>{value.slice(cursor, end)}</Text>
      <Text>{value.slice(end)}</Text>
    </Text>
  )
}

export function FormOverlay({ form, onUpdate, onSubmit, onCancel, maxRows = 8 }: FormOverlayProps) {
  const theme = useTheme()
  const tc = useCliTranslations("cliUiCommon")
  const ts = useCliTranslations("cliUiSettings")
  const field = form.fields[form.activeField]
  const chromeRows = 4 + (form.error ? 1 : 0)
  const window = windowListWithinRows(
    form.fields.length,
    form.activeField,
    Math.max(1, contentRows(maxRows, chromeRows))
  )

  useModalInput(
    (input, key) => {
      if (key.escape) return onCancel()
      if (key.return) return onSubmit()
      if (key.tab) return onUpdate(key.shift ? formPrevField(form) : formNextField(form))
      if (key.downArrow) return onUpdate(formNextField(form))
      if (key.upArrow) return onUpdate(formPrevField(form))
      if (!field) return

      if (field.spec.type === "enum" && field.spec.options && field.spec.options.length > 0) {
        if (key.leftArrow || key.rightArrow) {
          const opts = field.spec.options
          const cur = opts.indexOf(field.value)
          const delta = key.rightArrow ? 1 : -1
          const next = opts[(((cur + delta) % opts.length) + opts.length) % opts.length]
          onUpdate(formSetValue(form, next))
        }
        return
      }
      if (field.spec.type === "boolean") {
        if (input === " " || key.leftArrow || key.rightArrow) {
          onUpdate(formSetValue(form, field.value === "true" ? "false" : "true"))
        }
        return
      }
      if (key.leftArrow) {
        return onUpdate(
          formEditField(form, { op: "move", dir: key.meta || key.ctrl ? "word-left" : "left" })
        )
      }
      if (key.rightArrow) {
        return onUpdate(
          formEditField(form, { op: "move", dir: key.meta || key.ctrl ? "word-right" : "right" })
        )
      }
      if (key.home || (key.ctrl && input === "a")) {
        return onUpdate(formEditField(form, { op: "move", dir: "home" }))
      }
      if (key.end || (key.ctrl && input === "e")) {
        return onUpdate(formEditField(form, { op: "move", dir: "end" }))
      }
      if (key.ctrl && input === "u") return onUpdate(formEditField(form, { op: "kill-to-start" }))
      if (key.ctrl && input === "k") return onUpdate(formEditField(form, { op: "kill-to-end" }))
      if ((key.ctrl && input === "w") || (key.meta && key.backspace)) {
        return onUpdate(formEditField(form, { op: "delete-word" }))
      }
      if (key.meta && input === "b") {
        return onUpdate(formEditField(form, { op: "move", dir: "word-left" }))
      }
      if (key.meta && input === "f") {
        return onUpdate(formEditField(form, { op: "move", dir: "word-right" }))
      }
      if (key.backspace) return onUpdate(formEditField(form, { op: "backspace" }))
      if (key.delete) return onUpdate(formEditField(form, { op: "delete-forward" }))
      if (input && !key.ctrl && !key.meta && !isMouseSequence(input)) {
        onUpdate(formEditField(form, { op: "insert", text: input }))
      }
    },
    {
      // A paste fills the focused text field at its cursor; choice fields
      // (enum, boolean) take no text, so a pasted space never flips a toggle.
      onPaste: (text) => {
        if (!field || field.spec.type === "enum" || field.spec.type === "boolean") return
        const insert = singleLinePasteText(text)
        if (insert) onUpdate(formEditField(form, { op: "insert", text: insert }))
      },
    }
  )

  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1}>
      <Text bold color={theme.accent}>
        {form.title}
      </Text>
      {window.above > 0 ? (
        <Text color={theme.muted}>{tc("moreAbove", { count: window.above })}</Text>
      ) : null}
      {form.fields.slice(window.start, window.end).map((f, offset) => {
        const i = window.start + offset
        const active = i === form.activeField
        const display =
          f.spec.type === "enum" ? (
            <Text color={theme.muted}>{`‹ ${f.value || "—"} ›`}</Text>
          ) : f.spec.type === "boolean" ? (
            <Text color={theme.muted}>{f.value === "true" ? "[x]" : "[ ]"}</Text>
          ) : (
            renderEditableField(f, active, theme.accent, theme.muted)
          )
        return (
          <Text key={f.spec.name} color={active ? theme.accent : undefined}>
            {active ? "❯ " : "  "}
            {f.spec.label}
            {f.spec.required ? "*" : ""}: {display}
          </Text>
        )
      })}
      {window.below > 0 ? (
        <Text color={theme.muted}>{tc("moreBelow", { count: window.below })}</Text>
      ) : null}
      {form.error && <Text color={theme.danger}>{form.error}</Text>}
      <OverlayFooter hint={ts("formFooter")} />
    </Box>
  )
}
