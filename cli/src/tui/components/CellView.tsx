/**
 * Renders one transcript cell. A thin switch over the cell kinds — the
 * substance (markdown tokenizing, diff formatting, tool summaries, todo parsing)
 * lives in the pure `markdown/*` and `format/*` modules.
 */
import React from "react"
import { Box, Text } from "ink"
import { Spinner } from "./Spinner"

import { Markdown } from "./Markdown"
import { DiffView } from "./DiffView"
import { useTheme } from "../theme/context"
import { useRenderPrefs, useScreenReader } from "../render/context"
import { useGraphicsProtocol, useGraphicsSink } from "../render/graphics-sink"
import { useElapsedSeconds } from "../render/use-elapsed-seconds"
import { sanitizeCell } from "../render/sanitize-cell"
import {
  describeContentPart,
  prepareToolResultBody,
  resolveToolCardModel,
} from "../render/cell-view-model"
import { stringWidth, truncateToWidth } from "../markdown/width"
import { toolResultLang } from "../format/result-render"
import { extractResultImages, type ExtractedImage } from "../format/result-images"
import { buildImageEscape, describeInlineImage } from "../format/terminal-graphics"
import {
  toolFileLine,
  toolFilePath,
  toolGlyph,
  toolHeaderLabel,
  toolKind,
  TODO_MARK,
  todoLabel,
  selectVisibleTodos,
} from "../format/tools"
import {
  formatResultDescriptor,
  type ResultTone,
  type ToolResultDescriptor,
} from "../format/tool-result"
import { planStats, planTitle } from "../runtime/plan"
import { useCliTranslations } from "../i18n"
import { terminalFileHref } from "../runtime/editor"
import { osc8Link, supportsHyperlinks } from "../markdown/hyperlink"
import { userMessageSpans } from "../render/cell-terminal-block"
import { defaultStyleColors, TerminalSpans } from "./TerminalSpans"
import type {
  AssistantCell,
  Cell,
  BashCell,
  CanonicalEventCell,
  CommentaryCell,
  ContentPartCell,
  ErrorCell,
  NoticeCell,
  PlanCell,
  ThinkingCell,
  TodoCell,
  ToolCell,
  UserCell,
} from "../state/types"

function UserView({ cell }: { cell: UserCell }) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const hyperlinks = !screenReader && supportsHyperlinks(process.env)
  const colors = defaultStyleColors(theme, { plain: undefined })
  return (
    <Box>
      <Text color={theme.userPrompt} bold>
        ›{" "}
      </Text>
      <Text>
        <TerminalSpans
          spans={userMessageSpans(cell.text)}
          colors={colors}
          hyperlinks={hyperlinks}
          screenReader={screenReader}
        />
      </Text>
    </Box>
  )
}

function AssistantView({ cell, columns }: { cell: AssistantCell; columns: number }) {
  return <Markdown raw={cell.raw} columns={columns} />
}

function ThinkingView({
  cell,
  columns,
  forceExpanded = false,
}: {
  cell: ThinkingCell
  columns: number
  forceExpanded?: boolean
}) {
  // `∴` (therefore) marks reasoning the way Claude Code / OpenCode do; the body
  // is rendered as markdown (reusing {@link Markdown}) so a model's structured
  // reasoning — lists, code, emphasis — reads properly when expanded.
  const theme = useTheme()
  const t = useCliTranslations("cliUiCommon")
  const collapsed = forceExpanded ? false : cell.collapsed
  return (
    <Box flexDirection="column">
      <Text color={theme.thinking} dimColor>
        {collapsed ? "▸" : "▾"} ∴ {t("cell.thinking")}
      </Text>
      {!collapsed && (
        <Box flexDirection="column" paddingLeft={2}>
          <Markdown raw={cell.text} columns={columns} />
        </Box>
      )}
    </Box>
  )
}

const STATUS_ICON: Record<ToolCell["status"], string> = {
  running: "⏳",
  done: "✓",
  error: "✗",
  cancelled: "○",
}

function toolStatusColor(status: ToolCell["status"], theme: ReturnType<typeof useTheme>): string {
  switch (status) {
    case "running":
      return theme.statusRunning
    case "done":
      return theme.statusDone
    case "error":
      return theme.statusError
    case "cancelled":
      return theme.muted
  }
}

/** The leading status glyph for a tool/subagent card: an animated spinner while
 * running (in the live region), else the static ✓/✗ icon. */
function StatusGlyph({ status, color }: { status: ToolCell["status"]; color: string }) {
  if (status === "running") {
    return (
      <Text color={color}>
        <Spinner />{" "}
      </Text>
    )
  }
  return <Text color={color}>{STATUS_ICON[status]} </Text>
}

/** A dim "· Ns" elapsed-time hint, shown only while a tool is running. */
function ElapsedHint({ status }: { status: ToolCell["status"] }) {
  const theme = useTheme()
  const elapsed = useElapsedSeconds(status === "running")
  if (status !== "running" || elapsed <= 0) return null
  return (
    <Text color={theme.muted} dimColor>
      {" "}
      · {elapsed}s
    </Text>
  )
}

/** "[mcp]" / "[plugin]" namespace badge; builtins get nothing. */
function ToolBadge({ toolName }: { toolName: string }) {
  const theme = useTheme()
  const kind = toolKind(toolName)
  if (kind === "builtin") return null
  return (
    <Text color={kind === "mcp" ? theme.toolMcp : theme.toolPlugin} dimColor>
      [{kind}]{" "}
    </Text>
  )
}

/**
 * Wrap a tool card's summary in an OSC-8 hyperlink to the file it references, so
 * a terminal click opens the editor. Returns the plain summary unchanged when
 * the tool has no file path or the terminal can't render hyperlinks (no escape
 * bytes leak). VS Code's integrated terminal opens `vscode://file/…:line`; other
 * terminals get a `file://` URL handled by the OS.
 */
function linkifyToolSummary(cell: ToolCell, summary: string): string {
  if (!summary) return summary
  const filePath = toolFilePath(cell.toolName, cell.input)
  if (!filePath || !supportsHyperlinks(process.env)) return summary
  return osc8Link(
    terminalFileHref(filePath, toolFileLine(cell.toolName, cell.input)),
    summary,
    true
  )
}

/** Colour of a result chip by tone. Neutral chips stay dim so a settled card
 * reads as one quiet row, while a diff's +/- keeps its diff colour. */
function toneColor(tone: ResultTone, theme: ReturnType<typeof useTheme>): string {
  return tone === "success" ? theme.diffAdded : tone === "error" ? theme.danger : theme.muted
}

/** The header's right-hand chip: "12 matches", "+5 -2", "320 lines". Errors are
 * excluded by {@link isDetailDescriptor} and render on the detail line instead,
 * where the message gets the full row width. */
function ResultChip({ descriptor }: { descriptor: ToolResultDescriptor }) {
  const theme = useTheme()
  return (
    <Text color={toneColor(descriptor.tone, theme)} dimColor={descriptor.tone === "neutral"}>
      {" "}
      · {formatResultDescriptor(descriptor)}
    </Text>
  )
}

/** The disclosure caret. Printed only when the card actually has a body to
 * reveal, so a bodyless call is not advertising an expansion that does nothing.
 * The caret is the whole affordance: the command that opens the body
 * (`/inspect`) is already advertised once in the footer hint, and repeating it
 * on every settled row buried the transcript it was meant to make legible. */
function Disclosure({ shown, collapsed }: { shown: boolean; collapsed: boolean }) {
  const theme = useTheme()
  if (!shown) return null
  return (
    <Text color={theme.muted} dimColor>
      {collapsed ? "▸ " : "▾ "}
    </Text>
  )
}

/** The indented body of an expanded card: a left rule that ties the output to
 * its header, the terminal counterpart of the web row's `border-l` nest. */
function CardBody({ children }: { children: React.ReactNode }) {
  const theme = useTheme()
  return (
    // marginLeft 2 + the 1-cell border + paddingLeft 1 puts the rule directly
    // under the header's caret and costs exactly the 4 columns the written-block
    // renderer's `  │ ` prefix costs, so both layouts wrap a body identically.
    <Box
      flexDirection="column"
      marginLeft={2}
      paddingLeft={1}
      borderStyle="single"
      borderTop={false}
      borderRight={false}
      borderBottom={false}
      borderColor={theme.borderSubtle}
    >
      {children}
    </Box>
  )
}

/**
 * Unified presentation for both regular tool cards and delegated sub-agent
 * dispatches (`task` / `dispatch_agent` / `agent`). All business rules live in
 * {@link resolveToolCardModel} so Ink scrollback and fullscreen blocks agree.
 */
function ToolView({
  cell,
  columns,
  forceExpanded = false,
}: {
  cell: ToolCell
  columns: number
  forceExpanded?: boolean
}) {
  const theme = useTheme()
  const collapsed = forceExpanded ? false : cell.collapsed
  const model = resolveToolCardModel(cell, !collapsed)
  // Make the file path a clickable OSC-8 hyperlink so a Ctrl/Cmd-click opens it
  // in the editor (vscode://file inside a VS Code terminal, else file://). Only
  // on terminals with confirmed OSC-8 support: the link bytes are zero-width, so
  // the displayed text and column math are unchanged.
  const summaryDisplay = model.subagent ? "" : linkifyToolSummary(cell, model.summary)
  return (
    <Box flexDirection="column">
      <Text>
        <StatusGlyph status={cell.status} color={toolStatusColor(cell.status, theme)} />
        <Disclosure shown={model.collapsible} collapsed={collapsed} />
        {model.subagent ? (
          <>
            <Text color={theme.accent} bold>
              ◆ {model.subagent.name}
            </Text>
            <Text color={theme.muted} dimColor={cell.status !== "cancelled"}>
              {" "}
              {model.subagent.kindLabel} · {model.subagent.statusLabel}
            </Text>
          </>
        ) : (
          <>
            <ToolBadge toolName={cell.toolName} />
            <Text color={theme.muted}>{toolGlyph(cell.toolName)} </Text>
            {/* Label from the protocol when there is one, canonical name otherwise.
                `cell.toolName` still drives every formatter above. */}
            <Text bold>{cell.displayTitle ?? toolHeaderLabel(cell.toolName)}</Text>
            {model.summary ? <Text color={theme.text}> {summaryDisplay}</Text> : null}
            {cell.status === "cancelled" ? <Text color={theme.muted}> · stopped</Text> : null}
          </>
        )}
        <ElapsedHint status={cell.status} />
        {model.chip ? <ResultChip descriptor={model.chip} /> : null}
        {model.missingDetails ? (
          <Text color={cell.status === "error" ? theme.danger : theme.muted} dimColor>
            {" "}
            · {model.missingDetails}
          </Text>
        ) : null}
      </Text>
      {model.subagent?.task ? (
        <Box paddingLeft={2}>
          <Text color={theme.muted}>{model.subagent.task}</Text>
        </Box>
      ) : null}
      {collapsed && model.detail ? (
        <Box paddingLeft={2}>
          <Text color={model.detail.tone === "error" ? theme.danger : theme.text}>
            ↳ {model.detail.text}
          </Text>
        </Box>
      ) : null}
      {model.diffPreview.lines.length > 0 ? (
        <CardBody>
          {model.diffPreview.hidden > 0 ? (
            <Text color={theme.muted} dimColor>
              {`    ⋯ ${model.diffPreview.hidden} earlier line${model.diffPreview.hidden === 1 ? "" : "s"} truncated`}
            </Text>
          ) : null}
          <DiffView diff={model.diffPreview.lines} lang={model.diffLang} />
        </CardBody>
      ) : null}
      {!collapsed && model.diff.length === 0 && model.hasUsefulResult ? (
        <CardBody>
          <ToolResult
            columns={columns}
            result={cell.result}
            input={cell.input}
            lang={model.subagent ? undefined : toolResultLang(cell.toolName, cell.input)}
          />
        </CardBody>
      ) : null}
    </Box>
  )
}

/**
 * Expanded tool result = any inline images (rendered as graphics) plus the
 * textual body with image base64 elided, so an image result no longer floods
 * the transcript with a base64 wall.
 */
function ToolResult({
  result,
  input,
  lang,
  columns,
}: {
  result: unknown
  input?: Record<string, unknown>
  lang?: string
  columns: number
}) {
  const images = extractResultImages(result)
  if (images.length === 0) {
    return <ResultBody columns={columns} result={result} input={input} lang={lang} />
  }
  return (
    <Box flexDirection="column">
      <ToolImages images={images} columns={columns} />
      <ResultBody columns={columns} result={result} input={input} lang={lang} />
    </Box>
  )
}

/**
 * Renders the image blocks pulled out of a tool result in `<Static>` scrollback.
 * On a graphics-capable terminal backed by {@link GraphicsTokenRegistry}, each
 * image registers a bounded Kitty/iTerm2 escape and emits an Ink-safe OSC-8
 * sentinel rewritten to raw graphics bytes right before hitting stdout (bypassing
 * Ink ≥7/8's APC/OSC-1337 stripping). Elsewhere it degrades cleanly to a one-line
 * placeholder instead of dumping base64.
 */
function ToolImages({ images, columns }: { images: ExtractedImage[]; columns: number }) {
  const theme = useTheme()
  const screenReader = useScreenReader()
  const sink = useGraphicsSink()
  const protocol = useGraphicsProtocol(screenReader)
  const env = sink.env ?? process.env
  const maxCols = Math.max(4, Math.min(60, columns - 4))
  return (
    <Box flexDirection="column">
      {images.map((img, i) => {
        const desc = describeInlineImage(img, screenReader ? "none" : protocol, { maxCols })
        const seq =
          !screenReader && sink.tokenRegistry && desc.inline
            ? buildImageEscape(protocol, desc.buffer, `image-${i}`, {
                mediaType: img.mediaType,
                maxCols: desc.cols,
                maxRows: desc.rows,
                env,
              })
            : null
        if (seq && sink.tokenRegistry) {
          const sentinel = sink.tokenRegistry.register(seq)
          return (
            <Box key={i} flexDirection="column">
              <Text color={theme.muted} dimColor>
                {desc.caption}
              </Text>
              <Text>{sentinel}</Text>
            </Box>
          )
        }
        return (
          <Text key={i} color={theme.muted} dimColor>
            {desc.fallbackLine}
          </Text>
        )
      })}
    </Box>
  )
}

/**
 * Renders an expanded tool/file result: syntax-highlighted (per render prefs +
 * the detected `lang`), optionally line-numbered, line-capped. A very large
 * result (over `pagerThresholdLines`) collapses to a short preview plus a
 * "open in pager" hint instead of flooding the transcript.
 */
function ResultBody({
  result,
  input,
  lang,
  columns,
}: {
  result: unknown
  input?: Record<string, unknown>
  lang?: string
  columns: number
}) {
  const theme = useTheme()
  const prefs = useRenderPrefs()
  const body = prepareToolResultBody({
    result,
    input,
    lang,
    prefs,
    palette: theme,
    maxWidth: columns,
    gutterWidth: 4,
    preview: true,
  })
  if (!body) return null

  return (
    <Box flexDirection="column">
      {body.lines.map((line, i) =>
        body.colored ? (
          <Text key={i}>{line}</Text>
        ) : (
          <Text key={i} color={theme.text}>
            {line}
          </Text>
        )
      )}
      {body.clipped ? <Text color={theme.warning}>/expand · long lines shortened</Text> : null}
      {body.tooBig ? (
        <Text color={theme.warning} dimColor>
          {`… ${body.totalLines} lines total — open full output: /expand`}
        </Text>
      ) : body.hiddenLines > 0 ? (
        <Text color={theme.warning} dimColor>
          {`… +${body.hiddenLines} more line${body.hiddenLines === 1 ? "" : "s"} hidden — /expand`}
        </Text>
      ) : null}
    </Box>
  )
}

function TodoView({
  cell,
  columns,
  maxRows,
}: {
  cell: TodoCell
  columns: number
  maxRows?: number
}) {
  const theme = useTheme()
  const t = useCliTranslations("cliUiCommon")
  const bounded = maxRows !== undefined
  const { items, hidden, done } = bounded
    ? selectVisibleTodos(cell.todos, maxRows)
    : { items: cell.todos, hidden: 0, done: 0 }
  if (bounded && maxRows < 1) return null
  if (bounded && maxRows <= 2) {
    const current =
      cell.todos.find((todo) => todo.status === "in_progress") ??
      cell.todos.find((todo) => todo.status === "pending")
    const count = `${done}/${cell.todos.length}`
    const label = current ? `${TODO_MARK[current.status]} ${todoLabel(current)}` : t("todos")
    const prefix = truncateToWidth(
      label.replace(/[\r\n]+/g, " "),
      Math.max(0, columns - stringWidth(count) - 3)
    )
    return (
      <Text color={theme.accent} wrap="truncate-end">
        {prefix ? `${prefix} · ${count}` : truncateToWidth(count, columns)}
      </Text>
    )
  }
  return (
    <Box flexDirection="column" flexShrink={0}>
      {(!bounded || maxRows > 1 || hidden === 0) && (
        <Text bold color={theme.accent} wrap="truncate-end">
          {t("todos")}
        </Text>
      )}
      {items.map((todo, i) => (
        <Text
          key={todo.id ?? i}
          color={
            todo.status === "completed"
              ? theme.statusDone
              : todo.status === "in_progress"
                ? theme.statusRunning
                : undefined
          }
          strikethrough={todo.status === "completed"}
          wrap={bounded ? "truncate-end" : "wrap"}
        >
          {bounded
            ? truncateToWidth(
                `${TODO_MARK[todo.status]} ${todoLabel(todo).replace(/[\r\n]+/g, " ")}`,
                columns
              )
            : `${TODO_MARK[todo.status]} ${todoLabel(todo)}`}
        </Text>
      ))}
      {hidden > 0 && (
        <Text color={theme.muted} wrap="truncate-end">
          {t("todosMore", { count: hidden, done, total: cell.todos.length })}
        </Text>
      )}
    </Box>
  )
}

/** A plan-mode proposal, framed and labelled so it reads as a distinct artifact
 * the user is meant to review and approve (vs. an ordinary reply). Compact by
 * design: the full plan renders as a scrollable body inside the approval overlay
 * (see `PlanApprovalOverlay`), so this transcript cell is just a reference line —
 * the persistent full text stays reachable via `/plan`. */
function PlanView({ cell }: { cell: PlanCell }) {
  const theme = useTheme()
  const t = useCliTranslations("cliUiCommon")
  const { steps, lines } = planStats(cell.raw)
  const title = planTitle(cell.raw)
  const size = steps > 0 ? `${steps} step${steps === 1 ? "" : "s"}` : `${lines} lines`
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1}>
      <Text color={theme.accent} bold>
        {t("cell.planReady")}
      </Text>
      <Text color={theme.muted} dimColor>
        {`${title} · ${size} · ${t("cell.planHint")}`}
      </Text>
    </Box>
  )
}

function ErrorView({ cell }: { cell: ErrorCell }) {
  const theme = useTheme()
  // A classified error carries a remediation hint — render it dim on a second
  // line under the message so the fix is right there (not just the raw fault).
  if (cell.hint) {
    return (
      <Box flexDirection="column">
        <Text color={theme.danger}>✗ {cell.message}</Text>
        <Text color={theme.muted} dimColor>
          {"  ↳ "}
          {cell.hint}
        </Text>
      </Box>
    )
  }
  return <Text color={theme.danger}>✗ {cell.message}</Text>
}

function NoticeView({ cell }: { cell: NoticeCell }) {
  const theme = useTheme()
  if (cell.tone === "interrupted") {
    return (
      <Text>
        <Text color={theme.muted}>── </Text>
        <Text color={theme.warning}>Turn stopped by user</Text>
        <Text color={theme.muted}> ──</Text>
      </Text>
    )
  }
  return (
    <Text color={theme.muted} dimColor>
      • {cell.message}
    </Text>
  )
}

function CommentaryView({ cell, columns }: { cell: CommentaryCell; columns: number }) {
  const theme = useTheme()
  return (
    <Box flexDirection="column">
      <Text color={theme.secondary} dimColor>
        {cell.done ? "◆" : "◇"} commentary
      </Text>
      <Box paddingLeft={2}>
        <Markdown raw={cell.text} streaming={!cell.done} columns={columns} />
      </Box>
    </Box>
  )
}

function ContentPartView({ cell }: { cell: ContentPartCell }) {
  const theme = useTheme()
  const desc = describeContentPart(cell.part, cell.partId)
  switch (desc.type) {
    case "sources":
      return (
        <Box flexDirection="column">
          <Text color={theme.secondary} bold>
            {desc.header}
          </Text>
          {desc.sources.map((source) => {
            const display =
              source.safeUrl && supportsHyperlinks(process.env)
                ? osc8Link(source.safeUrl, source.label)
                : source.label
            return (
              <Text key={source.id} color={theme.muted}>
                [{source.index}] {display}
                {source.scoreLabel ? ` · ${source.scoreLabel}` : ""}
                {source.snippet ? ` — ${source.snippet}` : ""}
              </Text>
            )
          })}
        </Box>
      )
    case "file":
      return (
        <Box flexDirection="column" borderStyle="round" borderColor={theme.border} paddingX={1}>
          <Text bold>{desc.header}</Text>
          <Text color={theme.muted}>{desc.uri}</Text>
          {desc.preview ? <Text>{desc.preview}</Text> : null}
          <Text color={theme.accent} dimColor>
            {desc.commandHint}
          </Text>
        </Box>
      )
    case "a2ui":
      return (
        <Box flexDirection="column" borderStyle="round" borderColor={theme.accent} paddingX={1}>
          <Text color={theme.accent} bold>
            {desc.header}
          </Text>
          <Text color={theme.muted}>
            {desc.sourceLabel} · open with {desc.commandHint}
          </Text>
        </Box>
      )
    case "artifact-ref":
      return (
        <Text color={theme.secondary}>
          {desc.header} · {desc.commandHint}
        </Text>
      )
    case "canvas-ref":
      return (
        <Text color={theme.secondary}>
          {desc.header} · {desc.commandHint}
        </Text>
      )
    case "custom":
      return (
        <Box flexDirection="column">
          <Text color={theme.secondary} bold>
            {desc.header}
          </Text>
          <Text color={theme.muted}>{desc.summary}</Text>
          <Text color={theme.accent} dimColor>
            {desc.commandHint}
          </Text>
        </Box>
      )
  }
}

function CanonicalEventView({ cell }: { cell: CanonicalEventCell }) {
  const theme = useTheme()
  const color =
    cell.level === "error" ? theme.danger : cell.level === "warning" ? theme.warning : theme.muted
  return (
    <Text color={color} dimColor={cell.level === "info"}>
      {cell.level === "error" ? "✗" : cell.level === "warning" ? "⚠" : "•"} {cell.title}:{" "}
      {cell.summary}
    </Text>
  )
}

function BashView({ cell }: { cell: BashCell }) {
  const theme = useTheme()
  const t = useCliTranslations("cliUiCommon")
  const color =
    cell.status === "error"
      ? theme.statusError
      : cell.status === "running"
        ? theme.statusRunning
        : theme.muted
  return (
    <Box flexDirection="column">
      <Text>
        <Text color={theme.secondary}>! </Text>
        <Text bold>{cell.command}</Text>
        {cell.status === "running" ? (
          <Text color={theme.statusRunning}> {cell.background ? "(background) …" : "…"}</Text>
        ) : null}
      </Text>
      {cell.output ? (
        <Text color={color} dimColor>
          {cell.output}
        </Text>
      ) : null}
      {cell.status === "running" ? (
        <Text color={theme.muted} dimColor>
          {cell.background ? t("cell.bashBgHint") : t("cell.bashFgHint")}
        </Text>
      ) : null}
    </Box>
  )
}

export const CellView = React.memo(function CellView({
  cell,
  columns = 80,
  todoMaxRows,
  forceExpanded = false,
}: {
  cell: Cell
  columns?: number
  todoMaxRows?: number
  /** Expand collapsible cells (`tool` / `thinking`) without cloning `cell` (P21). */
  forceExpanded?: boolean
}) {
  const safeCell = sanitizeCell(cell)
  switch (safeCell.kind) {
    case "user":
      return <UserView cell={safeCell} />
    case "assistant":
      return <AssistantView cell={safeCell} columns={columns} />
    case "thinking":
      return <ThinkingView cell={safeCell} columns={columns} forceExpanded={forceExpanded} />
    case "tool":
      return <ToolView cell={safeCell} columns={columns} forceExpanded={forceExpanded} />
    case "todo":
      return <TodoView cell={safeCell} columns={columns} maxRows={todoMaxRows} />
    case "plan":
      return <PlanView cell={safeCell} />
    case "error":
      return <ErrorView cell={safeCell} />
    case "notice":
      return <NoticeView cell={safeCell} />
    case "commentary":
      return <CommentaryView cell={safeCell} columns={columns} />
    case "content-part":
      return <ContentPartView cell={safeCell} />
    case "canonical-event":
      return <CanonicalEventView cell={safeCell} />
    case "bash":
      return <BashView cell={safeCell} />
  }
})
