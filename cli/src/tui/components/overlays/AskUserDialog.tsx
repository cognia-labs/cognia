/**
 * The `ask_user` elicitation overlay — the CLI counterpart of the desktop's
 * `components/chat/ask-user-dialog.tsx`. The agent calls the `ask_user` tool to
 * pause and ask the user a structured question; that call round-trips through
 * the plugin-tool wire into `useAskUserStore`, the App opens this overlay, and
 * the user's submission resolves the tool call so the turn continues. Without
 * this overlay the tool call blocks forever (the historical hang).
 *
 * Self-contained, like the MCP/skill panels: it owns its keyboard handling and
 * local draft state (selection + free text + a row cursor) via the modal input route, and
 * calls `onResolve` exactly once on submit (Enter) or cancel (Esc). The
 * navigation/answer logic is factored into the pure helpers below so it unit-
 * tests without Ink.
 */
import React, { useRef, useState } from "react"
import { Box, Text } from "ink"
import { useModalInput } from "../../input/input-router"
import type { DOMElement } from "ink"

import { useTheme } from "../../theme/context"
import { useScreenReader } from "../../render/context"
import { usePanelClick } from "../../input/use-panel-click"
import { handleSingleLineTextKey, pasteSingleLineText } from "../../input/use-text-input-keys"
import { sanitizeTerminalText } from "../../render/terminal-block"
import { OverlayFooter } from "../OverlayFooter"
import { windowByRowHeights, wrappedRows } from "../overlay-layout"
import { contentRows } from "../../layout/terminal-layout"
import type {
  AskUserAnswer,
  AskUserRequest,
  AskUserVisual,
} from "@/lib/ai/agent/execution/ask-user-tool"

/** The dialog's local draft: which options are checked, the free-text answer,
 * and which row the cursor is on (options first, then the text row when
 * `allowText`). */
export interface AskUserDraft {
  selected: string[]
  text: string
  cursor: number
}

/** Number of focusable rows: one per option, plus a free-text row when allowed. */
export function askUserRowCount(req: AskUserRequest): number {
  return req.options.length + (req.allowText ? 1 : 0)
}

/** Whether the cursor sits on the free-text row (the row after the options). */
export function isTextRow(req: AskUserRequest, cursor: number): boolean {
  return req.allowText && cursor === req.options.length
}

/** Whether the current draft is answerable — a selection, or (when free text is
 * allowed) some non-blank text. Mirrors the desktop `canSubmit` guard so Enter
 * on an empty prompt is a no-op rather than an empty answer. */
export function canSubmitAsk(req: AskUserRequest, draft: AskUserDraft): boolean {
  if (draft.selected.length > 0) return true
  if (req.allowText) return draft.text.trim().length > 0
  return false
}

/** Toggle one option in the draft. Multi-select toggles membership; single-
 * select replaces the selection (and clears it when re-picking the same value). */
export function toggleOption(
  req: AskUserRequest,
  draft: AskUserDraft,
  value: string
): AskUserDraft {
  if (req.multiSelect) {
    const selected = draft.selected.includes(value)
      ? draft.selected.filter((v) => v !== value)
      : [...draft.selected, value]
    return { ...draft, selected }
  }
  const selected = draft.selected[0] === value ? [] : [value]
  return { ...draft, selected }
}

/** Move the row cursor, clamped to `[0, rowCount)`. */
export function moveCursor(req: AskUserRequest, draft: AskUserDraft, delta: number): AskUserDraft {
  const rows = askUserRowCount(req)
  if (rows <= 1) return draft
  const cursor = Math.max(0, Math.min(rows - 1, draft.cursor + delta))
  return { ...draft, cursor }
}

/** The answer the model receives on submit. */
export function buildAnswer(draft: AskUserDraft): AskUserAnswer {
  return { selected: draft.selected, text: draft.text, cancelled: false }
}

function formatVisualPreview(visual: AskUserVisual): string[] {
  const heading = visual.title ? `${visual.title}:` : undefined
  switch (visual.kind) {
    case "table": {
      const head = visual.columns.map((c) => c.label).join(" │ ")
      const body = visual.rows
        .slice(0, 5)
        .map((row) =>
          visual.columns.map((c) => sanitizeTerminalText(row[c.name] ?? "")).join(" │ ")
        )
      return [heading, head, ...body].filter((l): l is string => Boolean(l))
    }
    case "mermaid":
      return [heading ?? "Diagram (Mermaid):", ...visual.code.split("\n").slice(0, 6)]
    case "image":
      return [
        heading ?? "Image:",
        `${sanitizeTerminalText(visual.alt ?? visual.src)} (${sanitizeTerminalText(visual.src)})`,
      ]
    case "chart":
      return [heading ?? "Chart preview", JSON.stringify(visual.chartSpec).slice(0, 120)]
  }
}

export function AskUserDialog({
  request,
  maxRows = 16,
  columns = 80,
  onResolve,
}: {
  request: AskUserRequest
  maxRows?: number
  columns?: number
  onResolve: (answer: AskUserAnswer) => void
}) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const [draft, setDraft] = useState<AskUserDraft>({ selected: [], text: "", cursor: 0 })
  const boxRef = useRef<DOMElement | null>(null)
  const innerWidth = Math.max(20, columns - 4)
  const questionRows = wrappedRows(request.question, innerWidth)
  const contextLines = request.context
    ? sanitizeTerminalText(request.context).split("\n").slice(0, 4)
    : []
  const visualLines = request.visual ? formatVisualPreview(request.visual) : []
  const focusedOption = !isTextRow(request, draft.cursor)
    ? request.options[draft.cursor]
    : undefined
  const activePreview = focusedOption?.preview
    ? sanitizeTerminalText(focusedOption.preview).split("\n").slice(0, 6)
    : []
  const sideBySidePreview = activePreview.length > 0 && innerWidth >= 86
  const chromeRows =
    3 +
    questionRows +
    (request.header || request.step ? 1 : 0) +
    contextLines.length +
    visualLines.length +
    (request.multiSelect ? 1 : 0) +
    (!sideBySidePreview && activePreview.length > 0 ? activePreview.length + 1 : 0) +
    (request.allowText && request.options.length > 0 ? 1 : 0)
  const descWidth = Math.max(10, innerWidth - 6)
  const optionHeights = request.options.map(
    (o) => 1 + (o.description ? wrappedRows(sanitizeTerminalText(o.description), descWidth) : 0)
  )
  const rowHeights = request.allowText ? [...optionHeights, 1] : optionHeights
  const budgetRows = Math.max(1, contentRows(maxRows, chromeRows))
  // Description-aware row windowing: delegate variable-height budgeting to
  // `windowByRowHeights`, shrinking for visible ↑/↓ scroll indicators so the
  // sum of rendered option rows + indicators stays within `budgetRows` (P46).
  const window = (() => {
    let win = windowByRowHeights(rowHeights, draft.cursor, budgetRows)
    for (let pass = 0; pass < 2; pass += 1) {
      const used = rowHeights.slice(win.start, win.start + win.count).reduce((a, b) => a + b, 0)
      const indicators = Number(win.above > 0) + Number(win.below > 0)
      if (used + indicators <= budgetRows || budgetRows - indicators <= 0) break
      win = windowByRowHeights(rowHeights, draft.cursor, budgetRows - indicators)
    }
    return {
      start: win.start,
      end: win.start + win.count,
      above: win.above,
      below: win.below,
    }
  })()
  const visibleOptions = request.options.slice(
    window.start,
    Math.min(window.end, request.options.length)
  )
  // Map every rendered terminal row (including multi-line descriptions) back to
  // its owning option index so clicking option 1 after a described option 0
  // picks option 1 rather than option 2.
  const renderedRowToOption: number[] = []
  visibleOptions.forEach((_opt, offset) => {
    const optionIndex = window.start + offset
    const h = optionHeights[optionIndex] ?? 1
    for (let k = 0; k < h; k++) renderedRowToOption.push(optionIndex)
  })

  const submit = () => {
    if (canSubmitAsk(request, draft)) onResolve(buildAnswer(draft))
  }
  const cancel = () => onResolve({ selected: [], text: "", cancelled: true })

  const headerRowsCount =
    questionRows +
    (request.header || request.step ? 1 : 0) +
    contextLines.length +
    visualLines.length +
    (request.multiSelect ? 1 : 0)
  const handleMouse = usePanelClick({
    boxRef,
    headerRows: headerRowsCount,
    hasAboveMore: window.above > 0,
    visibleCount: renderedRowToOption.length,
    onPick: (renderedRow) => {
      const optionIndex = renderedRowToOption[renderedRow]
      if (optionIndex === undefined) return
      const opt = request.options[optionIndex]
      if (!opt) return
      const picked = toggleOption(request, { ...draft, cursor: optionIndex }, opt.value)
      if (!request.multiSelect && canSubmitAsk(request, picked)) {
        onResolve(buildAnswer(picked))
        return
      }
      setDraft(picked)
    },
  })

  useModalInput(
    (input, key) => {
      if (handleMouse(input)) return
      if (key.escape) {
        cancel()
        return
      }
      if (key.return) {
        const onOption = !isTextRow(request, draft.cursor) && draft.cursor < request.options.length
        if (onOption && !request.multiSelect && draft.selected.length === 0) {
          const picked = toggleOption(request, draft, request.options[draft.cursor].value)
          if (canSubmitAsk(request, picked)) onResolve(buildAnswer(picked))
          return
        }
        submit()
        return
      }
      if (key.upArrow) {
        setDraft((d) => moveCursor(request, d, -1))
        return
      }
      if (key.downArrow) {
        setDraft((d) => moveCursor(request, d, 1))
        return
      }
      if (key.tab && request.allowText && request.options.length > 0) {
        setDraft((d) => ({
          ...d,
          cursor: isTextRow(request, d.cursor) ? 0 : request.options.length,
        }))
        return
      }
      const onText = isTextRow(request, draft.cursor)
      if (onText) {
        handleSingleLineTextKey(input, key, draft.text, {
          onChange: (text) => setDraft((d) => ({ ...d, text })),
        })
        return
      }
      // 1-9 number quick-select on option rows (P46).
      if (!key.ctrl && !key.meta && /^[1-9]$/.test(input)) {
        const idx = Number(input) - 1
        const opt = request.options[idx]
        if (opt) {
          const picked = toggleOption(request, { ...draft, cursor: idx }, opt.value)
          if (!request.multiSelect && canSubmitAsk(request, picked)) {
            onResolve(buildAnswer(picked))
            return
          }
          setDraft(picked)
        }
        return
      }
      // On an option row, Space toggles the focused choice.
      if (input === " " && draft.cursor < request.options.length) {
        setDraft((d) => toggleOption(request, d, request.options[d.cursor].value))
      }
    },
    {
      // Pasted text fills the free-text row only; on an option row a paste could
      // otherwise pick or toggle answers by number or space.
      onPaste: (text) => {
        if (!isTextRow(request, draft.cursor)) return
        pasteSingleLineText(text, draft.text, {
          onChange: (next) => setDraft((d) => ({ ...d, text: next })),
        })
      },
    }
  )

  const hint = request.multiSelect
    ? "↑/↓ move · 1-9/Space toggle · Enter submit · Esc cancel"
    : request.allowText && request.options.length === 0
      ? "type your answer · Enter submit · Esc cancel"
      : "↑/↓ move · 1-9 quick pick · Space/Enter select · Esc cancel"

  const optionsBody = (
    <Box flexDirection="column" flexGrow={1}>
      {window.above > 0 ? <Text color={theme.muted}>{`↑ ${window.above} more`}</Text> : null}
      {visibleOptions.map((o, offset) => {
        const i = window.start + offset
        const focused = !isTextRow(request, draft.cursor) && draft.cursor === i
        const checked = draft.selected.includes(o.value)
        const mark = request.multiSelect ? (checked ? "[x]" : "[ ]") : checked ? "(•)" : "( )"
        const num = i < 9 ? `${i + 1}. ` : ""
        return (
          <Box key={o.value} flexDirection="column">
            <Text color={focused ? theme.accent : undefined} bold={focused}>
              {focused ? "❯ " : "  "}
              {mark} {num}
              {sanitizeTerminalText(o.label)}
              {o.recommended ? <Text color={theme.success}> ★ Recommended</Text> : null}
            </Text>
            {o.description ? (
              <Text color={theme.muted} dimColor>
                {"      "}
                {sanitizeTerminalText(o.description)}
              </Text>
            ) : null}
          </Box>
        )
      })}
      {request.allowText && window.end > request.options.length ? (
        <Box marginTop={request.options.length > 0 ? 1 : 0}>
          <Text color={isTextRow(request, draft.cursor) ? theme.accent : theme.muted}>
            {isTextRow(request, draft.cursor) ? "❯ " : "  "}
          </Text>
          <Text>
            {draft.text}
            {isTextRow(request, draft.cursor) ? <Text color={theme.accent}>▏</Text> : null}
            {!draft.text && !isTextRow(request, draft.cursor) ? (
              <Text color={theme.muted} dimColor>
                (free text)
              </Text>
            ) : null}
          </Text>
        </Box>
      ) : null}
      {window.below > 0 ? <Text color={theme.muted}>{`↓ ${window.below} more`}</Text> : null}
    </Box>
  )

  return (
    <Box
      ref={boxRef}
      flexDirection="column"
      flexShrink={0}
      borderStyle={screenReader ? undefined : "round"}
      borderColor={theme.border}
      paddingX={1}
    >
      {request.header || request.step ? (
        <Text color={theme.secondary} bold>
          {[
            request.header ? `[${sanitizeTerminalText(request.header)}]` : "",
            request.step ? `Step ${request.step.current}/${request.step.total}` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      ) : null}
      <Text color={theme.accent} bold>
        {sanitizeTerminalText(request.question)}
      </Text>
      {contextLines.map((line, i) => (
        <Text key={`ctx-${i}`} color={theme.muted}>
          {line}
        </Text>
      ))}
      {visualLines.map((line, i) => (
        <Text key={`vis-${i}`} color={theme.info}>
          {line}
        </Text>
      ))}
      {request.multiSelect ? (
        <Text color={theme.muted} dimColor>
          Select one or more
        </Text>
      ) : null}
      {sideBySidePreview ? (
        <Box flexDirection="row" gap={2}>
          {optionsBody}
          <Box
            flexDirection="column"
            width={Math.floor(innerWidth * 0.45)}
            borderStyle={screenReader ? undefined : "single"}
            borderColor={theme.borderSubtle}
            paddingX={1}
          >
            {activePreview.map((line, i) => (
              <Text key={`prev-${i}`} color={theme.muted} wrap="truncate-end">
                {line}
              </Text>
            ))}
          </Box>
        </Box>
      ) : (
        <>
          {optionsBody}
          {activePreview.length > 0 ? (
            <Box flexDirection="column" marginTop={1}>
              {activePreview.map((line, i) => (
                <Text key={`prev-${i}`} color={theme.muted} dimColor wrap="truncate-end">
                  {"  │ "}
                  {line}
                </Text>
              ))}
            </Box>
          ) : null}
        </>
      )}
      <OverlayFooter hint={hint} />
    </Box>
  )
}
