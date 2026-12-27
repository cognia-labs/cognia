/**
 * Inline tool-approval prompt. Shows the requested tool + a one-line summary and
 * an allow / allow-always / deny select list. The chosen value becomes a
 * `CapturePermissionDecision` handed back to the paused capture via `onResolve`.
 */
import React from "react"
import { Box, Text, type DOMElement } from "ink"

import { DiffView } from "../DiffView"
import { useTheme } from "../../theme/context"
import { useScreenReader } from "../../render/context"
import { summarizeToolCall, isDiffTool } from "../../format/tools"
import { bareToolName, diffFilePath, formatEditDiff } from "../../markdown/diff"
import { diffLanguage } from "../../markdown/shiki-terminal"
import { listBuiltinTools, type BuiltinToolRiskLevel } from "@/lib/settings/builtin-tools"
import type { CapturePermissionDecision } from "@/lib/ai/agent/execution/capture-types"
import type { PermissionChoice, PermissionRequestEvent } from "../../state/types"
import { classifyToolCommand, shellCommandOf } from "../../../agent/command-approval"
import type { CommandVerdict } from "@cognia/plugin-contract/lib/claude/permissions/command-safety"
import { useModalEscape, useInputSnapshot, useModalInput } from "../../input/input-router"
import { moveIndex } from "../select-list-state"
import { usePanelClick } from "../../input/use-panel-click"
import { handleSingleLineTextKey, pasteSingleLineText } from "../../input/use-text-input-keys"
import { parseMouseEvent } from "../../input/mouse"
import { wrapTerminalSpans, sanitizeTerminalText } from "../../render/terminal-block"
import { clampScroll, positionLabel } from "../document-view"
import { applyDocumentScrollKey, ScrollableDocumentBody } from "../ScrollableDocumentBody"
import { WHEEL_SCROLL_LINES } from "../app/app-helpers"
import { useCliTranslations } from "../../i18n"

export function choiceToDecision(
  choice: PermissionChoice,
  toolName: string,
  deniedMessage = `Denied "${toolName}".`
): CapturePermissionDecision {
  if (choice.value === "deny") {
    return { decision: "deny", message: deniedMessage }
  }
  return { decision: choice.value }
}

/** Strip the MCP / plugin namespace (`mcp__<server>__<tool>` → `<tool>`) for display so
 * the prompt reads "Allow bash?" not "Allow mcp__cognia-tools__bash?". */
export function prettyToolName(name: string): string {
  return bareToolName(name)
}

const RISK_BY_NAME: Map<string, BuiltinToolRiskLevel> = new Map(
  listBuiltinTools().map((t) => [t.name, t.riskLevel])
)

const RISK_TOKEN = {
  low: "riskLow",
  medium: "riskMedium",
  high: "riskHigh",
} as const satisfies Record<BuiltinToolRiskLevel, string>

/** Verdict of the command classifier, as a risk level. */
const RISK_BY_VERDICT = {
  allow: "low",
  ask: "medium",
  deny: "high",
} as const satisfies Record<CommandVerdict, BuiltinToolRiskLevel>

/**
 * The risk level to badge this request with.
 *
 * A shell call is rated by its command, not by the fact that it is a shell
 * call. `bash` sits in the catalogue at `high` because `bash` can do anything,
 * which is true and useless: it put the same red badge on `ls` and on
 * `rm -rf /`, and a badge that never varies is one the reader stops seeing.
 * Everything else keeps the catalogue's level, and a tool outside the
 * catalogue (a custom MCP server) still has none.
 */
export function riskLevelFor(toolName: string, input?: unknown): BuiltinToolRiskLevel | undefined {
  const classification = input === undefined ? null : classifyToolCommand(toolName, input)
  if (classification) return RISK_BY_VERDICT[classification.verdict]
  return RISK_BY_NAME.get(prettyToolName(toolName))
}

/**
 * Where the selection starts.
 *
 * On Deny for a command the classifier calls catastrophic, so the dangerous
 * answer is never one blind Enter away. Everything else opens on "Allow once",
 * which is the answer the user wants almost every time they are asked.
 */
export function initialChoiceIndex(
  toolName: string,
  input: unknown,
  choices: readonly PermissionChoice[],
  defaultToNo = false
): number {
  if (!defaultToNo && classifyToolCommand(toolName, input)?.verdict !== "deny") return 0
  const deny = choices.findIndex((c) => c.value === "deny")
  return deny >= 0 ? deny : 0
}

/**
 * The one line that says why this is being asked, when the answer is not
 * already obvious from the command itself. Only the classifier can produce it,
 * so a non-shell tool has none.
 */
export function permissionReason(toolName: string, input: unknown): string | undefined {
  const classification = classifyToolCommand(toolName, input)
  if (!classification || classification.verdict === "allow") return undefined
  return classification.reason
}

/**
 * The line under the title: what this call actually does.
 *
 * Ordered by how concrete it is. The agent's own summary of the arguments wins,
 * then its description of the tool, then the path it named. The last branch is
 * the one that matters most: an approval with nothing to show has to SAY it has
 * nothing to show, because a bare "Allow bash?" reads as a UI that lost the
 * command rather than as an agent that never sent one.
 */
export function permissionDetail(
  req: PermissionRequestEvent,
  summary: string,
  fallback = "The agent sent no details with this request."
): string {
  if (req.toolName === "terminal_browser_open" || req.toolName === "terminal_browser_action") {
    const { destination, page, action, ref } = req.input
    let target = destination ?? page
    if (typeof target === "string" && /^https?:/i.test(target)) {
      try {
        const url = new URL(target)
        target = url.origin + url.pathname
      } catch {
        target = undefined
      }
    }
    const label = [action, ref, target].filter((v) => typeof v === "string").join(" · ")
    if (label) return label
  }
  if (summary) return summary
  if (req.description) return req.description
  if (req.blockedPath) return req.blockedPath
  return fallback
}

export function PermissionOverlay({
  req,
  choices: suppliedChoices,
  index,
  onMove,
  onResolve,
  onExit,
  maxRows = 18,
  columns = 80,
}: {
  req: PermissionRequestEvent
  choices: PermissionChoice[]
  index: number
  onMove: (delta: number) => void
  onResolve: (decision: CapturePermissionDecision) => void
  onExit?: () => void
  maxRows?: number
  columns?: number
}) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const choices = permissionChoicesForRequest(req, suppliedChoices)
  const t = useCliTranslations("cliUiApproval")
  const boxRef = React.useRef<DOMElement | null>(null)
  const [reading, setReading] = React.useState({ req, open: false, scroll: 0 })
  const [exitCommand, setExitCommand] = React.useState({ req, text: "" })
  const exitCommandRef = React.useRef({ req, text: "" })
  if (reading.req !== req) setReading({ req, open: false, scroll: 0 })
  // Exit is process-wide: a replacement approval cannot turn its trailing Enter into consent.
  if (exitCommand.req !== req) setExitCommand({ req, text: exitCommand.text })
  const input = (req.input as Record<string, unknown>) ?? {}
  const summary = summarizeToolCall(req.toolName, input)
  const detail = permissionDetail(req, summary, t("noDetails"))
  const name = prettyToolName(req.displayName ?? req.toolName)
  const risk = riskLevelFor(req.toolName, input)
  const reason = permissionReason(req.toolName, input)
  const bareName = prettyToolName(req.toolName)
  const diff = React.useMemo(
    () =>
      isDiffTool(bareName)
        ? formatEditDiff(bareName, (req.input as Record<string, unknown>) ?? {})
        : [],
    [bareName, req.input]
  )
  const diffLang = diff.length > 0 ? diffLanguage(diffFilePath(input) ?? "") : undefined
  const height = Math.max(1, Math.floor(maxRows))
  const width = Math.max(1, Math.floor(columns) - 1)
  const selected = Math.max(0, Math.min(index, choices.length - 1))
  const label = (choice: PermissionChoice) => {
    const standard = DEFAULT_PERMISSION_CHOICES.find((item) => item.value === choice.value)
    return standard?.label === choice.label ? t(choice.value) : choice.label
  }
  const title = t("title", { name })
  const command = shellCommandOf(req.toolName, req.input)
  // Gate JSON.stringify + terminal wrapping behind `reading.open` so arrow-key
  // selection and deny-feedback typing do not serialize & wrap large tool inputs.
  const body = reading.open
    ? [
        title,
        req.description,
        req.blockedPath,
        reason,
        command ? `${t("command")}\n${command}` : undefined,
        `${t("parameters")}\n${JSON.stringify(req.input ?? {}, null, 2)}`,
        diff.length
          ? `${t("diff")}\n${diff.map((line) => `${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "} ${line.text}`).join("\n")}`
          : undefined,
      ]
        .filter(Boolean)
        .join("\n\n")
    : ""
  const lines = React.useMemo(
    () => (body ? wrapTerminalSpans([{ text: body, style: "plain" }], width) : []),
    [body, width]
  )
  const viewport = Math.max(1, height - (height >= 3 ? 2 : height >= 2 ? 1 : 0))
  const start = clampScroll(reading.scroll, lines.length, viewport)
  const move = (delta: number) =>
    setReading((state) => ({
      ...state,
      scroll: clampScroll(start + delta, lines.length, viewport),
    }))
  const allChoices = height >= choices.length + 3
  const actionRows = allChoices ? choices.length : 1
  const headerRows = height >= 3 ? 1 : 0
  const footerRows = height >= 2 ? 1 : 0
  const bodyRows = Math.max(0, height - actionRows - headerRows - footerRows)
  const showDescription = bodyRows >= 2 && req.description && req.description !== detail
  const showReason = bodyRows >= (showDescription ? 3 : 2) && reason
  const diffRows = Math.max(0, bodyRows - 1 - (showDescription ? 1 : 0) - (showReason ? 1 : 0))
  const [denyFeedback, setDenyFeedback] = React.useState<{
    req: PermissionRequestEvent
    text: string | null
  }>({
    req,
    text: null,
  })
  const feedbackText = denyFeedback.req === req ? denyFeedback.text : null
  const liveRef = useInputSnapshot({ selected, open: reading.open, feedbackText, settled: false })
  const changeChoice = (delta: number) => {
    liveRef.current.selected = moveIndex(liveRef.current.selected, delta, choices.length)
    onMove(delta)
  }
  const changeReading = (open: boolean) => {
    liveRef.current.open = open
    setReading((state) => ({ ...state, open }))
  }
  const changeFeedback = (text: string | null) => {
    liveRef.current.feedbackText = text === null ? null : text.slice(0, 240)
    setDenyFeedback({ req, text: liveRef.current.feedbackText })
  }
  const finish = (decision: CapturePermissionDecision) => {
    // The next queued request can already own the gate while this handler is
    // still mounted. Do not move or resolve it before its first render.
    liveRef.current.settled = true
    onResolve(decision)
  }
  const resolve = (target: number) => {
    const choice = choices[target]
    if (choice) finish(choiceToDecision(choice, req.toolName, t("denied", { name: req.toolName })))
  }
  const mouse = usePanelClick({
    boxRef,
    headerRows: 0,
    borderRows: 0,
    hasAboveMore: false,
    visibleCount: actionRows,
    onPick: (offset) => resolve(allChoices ? offset : liveRef.current.selected),
    onWheel: (dir) => changeChoice(dir === "up" ? -1 : 1),
  })
  // The global interrupt route treats permission Escape as deny-and-stop.
  // Reading / deny-feedback is a nested surface: return to the pending decision first.
  const closeNested = () => {
    if (liveRef.current.settled) return true
    if (liveRef.current.feedbackText !== null) changeFeedback(null)
    else if (exitCommandRef.current.text) {
      exitCommandRef.current = { req, text: "" }
      setExitCommand({ req, text: "" })
    } else if (liveRef.current.open) changeReading(false)
    else return false
    return true
  }
  useModalEscape(closeNested)
  useModalInput(
    (input, key) => {
      if (liveRef.current.settled) return
      if (key.escape && closeNested()) return
      // Inline deny-with-feedback mode (`f` key, P47): lets the user guide the
      // model on what to do instead when denying a tool call.
      const current = liveRef.current
      if (current.feedbackText !== null) {
        if (key.return) {
          const msg = current.feedbackText.trim() || t("denied", { name: req.toolName })
          changeFeedback(null)
          finish(choiceToDecision({ label: "Deny", value: "deny" }, req.toolName, msg))
          return
        }
        handleSingleLineTextKey(input, key, current.feedbackText, { onChange: changeFeedback })
        return
      }
      // A pending approval owns Enter. Buffer an explicit exit command here so
      // typing /exit can never accidentally approve the selected tool instead.
      const bufferedCommand = exitCommandRef.current.text
      if (onExit && !current.open && (bufferedCommand || input.startsWith("/"))) {
        if (key.return || /[\r\n]/.test(input)) {
          const text = (bufferedCommand + input).replace(/[\r\n]+$/, "")
          exitCommandRef.current = { req, text }
          setExitCommand(exitCommandRef.current)
          if (text.trim() === "/exit") {
            liveRef.current.settled = true
            onExit()
          }
        } else if (key.backspace || key.delete) {
          exitCommandRef.current = { req, text: bufferedCommand.slice(0, -1) }
          setExitCommand(exitCommandRef.current)
        } else if (input && !key.ctrl && !key.meta) {
          exitCommandRef.current = { req, text: (bufferedCommand + input).slice(0, 80) }
          setExitCommand(exitCommandRef.current)
        }
        return
      }
      if (current.open) {
        if (key.return || input === "q" || input === "v") return changeReading(false)
        if (applyDocumentScrollKey(input, key, { start, total: lines.length, viewport, move }))
          return
        const event = parseMouseEvent(input)
        if (event?.kind === "wheel")
          move(event.dir === "up" ? -WHEEL_SCROLL_LINES : WHEEL_SCROLL_LINES)
        return
      }
      if (input === "v") return changeReading(true)
      if (input === "f" && !key.ctrl && !key.meta) {
        changeFeedback("")
        return
      }
      // Quick keys: 1-9 jump & resolve choice, y=allow, a=allow_always, n=deny (P47).
      if (!key.ctrl && !key.meta && /^[1-9]$/.test(input)) {
        const idx = Number(input) - 1
        if (idx < choices.length) return resolve(idx)
      }
      if (!key.ctrl && !key.meta && (input === "y" || input === "Y")) {
        const idx = choices.findIndex((c) => c.value === "allow")
        if (idx >= 0) return resolve(idx)
      }
      if (!key.ctrl && !key.meta && (input === "a" || input === "A")) {
        const idx = choices.findIndex((c) => c.value === "allow_always")
        if (idx >= 0) return resolve(idx)
      }
      if (!key.ctrl && !key.meta && (input === "n" || input === "N")) {
        const idx = choices.findIndex((c) => c.value === "deny")
        if (idx >= 0) return resolve(idx)
      }
      if (mouse(input)) return
      if (key.upArrow) return changeChoice(-1)
      if (key.downArrow) return changeChoice(1)
      if (key.return) return resolve(current.selected)
      if (key.escape)
        finish(
          choiceToDecision(
            { label: "Deny", value: "deny" },
            req.toolName,
            t("denied", { name: req.toolName })
          )
        )
    },
    {
      // A paste is never a decision. Only the deny-feedback field takes text; with
      // it closed the modal drops the paste (A01: a pasted `a` was "allow always").
      onPaste: (text) => {
        if (liveRef.current.settled || liveRef.current.feedbackText === null) return
        pasteSingleLineText(text, liveRef.current.feedbackText, { onChange: changeFeedback })
      },
    }
  )
  return (
    <Box flexDirection="column" flexShrink={0} width={width} height={height} overflow="hidden">
      {reading.open ? (
        <>
          {height >= 3 ? (
            <Box height={1} flexShrink={0}>
              <Text bold wrap="truncate-end">
                {sanitizeTerminalText(t("review", { name }))}
              </Text>
            </Box>
          ) : null}
          <ScrollableDocumentBody
            lines={lines}
            start={start}
            viewport={viewport}
            height={viewport}
            screenReader={screenReader}
            dimMuted={false}
          />
          {height >= 2 ? (
            <Box height={1} flexShrink={0}>
              <Text color={theme.muted} wrap="truncate-end">
                {t("back")} · {positionLabel(start, viewport, lines.length)} · {t("scroll")}
              </Text>
            </Box>
          ) : null}
        </>
      ) : (
        <>
          {headerRows ? (
            <Box height={1} flexShrink={0}>
              <Text bold color={theme.warning} wrap="truncate-end">
                {sanitizeTerminalText(title)}
                {risk ? <Text color={theme[RISK_TOKEN[risk]]}> [{t(risk)}]</Text> : null}
              </Text>
            </Box>
          ) : null}
          {bodyRows > 0 ? (
            <Box flexDirection="column" height={bodyRows} flexShrink={1} overflow="hidden">
              <Box flexDirection="column" flexShrink={0}>
                <Text color={theme.muted} wrap="truncate-end">
                  {sanitizeTerminalText(detail)}
                </Text>
                {showDescription ? (
                  <Text color={theme.muted} wrap="truncate-end">
                    {sanitizeTerminalText(req.description!)}
                  </Text>
                ) : null}
                {showReason ? (
                  <Text color={risk ? theme[RISK_TOKEN[risk]] : theme.muted} wrap="truncate-end">
                    {sanitizeTerminalText(reason!)}
                  </Text>
                ) : null}
                {diff.length > 0 && diffRows > 0 ? (
                  <DiffView diff={diff} lang={diffLang} maxLines={diffRows} />
                ) : null}
              </Box>
            </Box>
          ) : null}
          <Box ref={boxRef} flexDirection="column" height={actionRows} flexShrink={0}>
            {(allChoices ? choices : choices.slice(selected, selected + 1)).map(
              (choice, offset) => (
                <Text
                  key={choice.value}
                  color={(allChoices ? offset : selected) === selected ? theme.accent : undefined}
                  bold={(allChoices ? offset : selected) === selected}
                  wrap="truncate-end"
                >
                  {(allChoices ? offset : selected) === selected ? "❯ " : "  "}
                  {sanitizeTerminalText(label(choice))}
                </Text>
              )
            )}
          </Box>
          {footerRows ? (
            <Box height={1} flexShrink={0}>
              <Text color={feedbackText !== null ? theme.warning : theme.muted} wrap="truncate-end">
                {feedbackText !== null
                  ? t("denyReasonPrompt", { text: feedbackText })
                  : exitCommand.text
                    ? `› ${exitCommand.text}█`
                    : width < 70
                      ? t("compactActions")
                      : `${t("inspect")} · ${t("denyWithFeedback")} · ${t("actions")}`}
              </Text>
            </Box>
          ) : null}
        </>
      )}
    </Box>
  )
}

export const DEFAULT_PERMISSION_CHOICES: PermissionChoice[] = [
  { label: "Allow once", value: "allow" },
  { label: "Allow always", value: "allow_always" },
  { label: "Deny", value: "deny" },
]

export function permissionChoicesForRequest(
  request: Pick<PermissionRequestEvent, "suppressAlwaysAllowRule">,
  choices: PermissionChoice[] = DEFAULT_PERMISSION_CHOICES
): PermissionChoice[] {
  return request.suppressAlwaysAllowRule
    ? choices.filter((choice) => choice.value !== "allow_always")
    : choices
}
