/**
 * The single mutating region below the transcript that shows the current turn's
 * live reasoning, streaming answer, and running tool calls before they commit to
 * permanent cells.
 *
 * Reasoning is collapsed by default — just a `✻ Thinking…` indicator — so a long
 * chain-of-thought doesn't flood the terminal mid-turn. Tool cells stay live here
 * so status transitions (⏳→✓, ⏳→✗) re-render instantly; once a tool completes
 * it is moved to `<Static>` cells at the next commit boundary.
 *
 * In the fullscreen viewport the streamed reply is virtualized with the history
 * ({@link LiveReply}): it is laid out as the block it commits as and only its
 * rows near the viewport are mounted. Scrollback prints it whole, as Markdown.
 */
import React from "react"
import { Box, Text, useBoxMetrics, type DOMElement } from "ink"

import { Markdown } from "./Markdown"
import { useTheme } from "../theme/context"
import { useCliTranslations } from "../i18n"
import { useRenderPrefs } from "../render/context"
import { usePacedReveal } from "../render/use-paced-reveal"
import { needsBlankAfter } from "../render/transcript-spacing"
import type { Cell, Inflight as InflightState } from "../state/types"
import type { LiveReplyMetric } from "../state/virtual-block-index"
import { CellView } from "./CellView"
import { ContextGroupView } from "./ContextGroupView"
import { LiveReply, type ScrollViewportRows } from "./VirtualizedTranscript"
import { groupContextRuns } from "../format/context-group"
import { toolDetailLine } from "../format/tools"
import { ThinkingPulse } from "./Spinner"

/** The fullscreen viewport as the live region sees it. */
export interface LiveViewport extends ScrollViewportRows {
  /** Content row the live region starts on: the end of the committed rows. */
  startRow: number
}

/** The scroll controller's id for the streamed `inflight.text` reply. */
export const INFLIGHT_REPLY_ID = "inflight"

/** Only the committed cell's kind matters to the spacing rule. */
const REPLY_CELL: Cell = { id: INFLIGHT_REPLY_ID, kind: "assistant", raw: "" }

export const Inflight = React.memo(function Inflight({
  inflight,
  pending = [],
  awaitingApproval = false,
  verbose = false,
  epoch,
  columns = 80,
  viewport,
  onReplyMetrics,
}: {
  inflight: InflightState
  /**
   * Cells that arrived while this region had content on screen, painted under
   * it until the turn commits. They are the reason a notice about the third
   * tool call no longer appears above the first one's output.
   */
  pending?: readonly Cell[]
  /** Presentation only: the permission overlay owns whether the turn is waiting. */
  awaitingApproval?: boolean
  /** Detail mode (Ctrl+O): when on, the live reasoning text is shown in full. */
  verbose?: boolean
  /** Turn identity — restarts the paced reveal so a SHORT turn after a long one
   * animates from zero instead of inheriting the previous character count. */
  epoch?: number
  columns?: number
  /** Fullscreen only: where this region starts in the scroll content and what
   * the viewport shows. Without it (scrollback) the reply is printed whole. */
  viewport?: LiveViewport
  /** Fullscreen only: each streamed reply's exact height, keyed by reply id
   * ({@link INFLIGHT_REPLY_ID} or the pending cell's id); null once it is gone.
   * Must be stable: a new callback re-reports the reply as new. */
  onReplyMetrics?: (id: string, metric: LiveReplyMetric | null) => void
}) {
  const theme = useTheme()
  const t = useCliTranslations("cliUiCommon")
  // Paced "typing" reveal of the live answer — only on an interactive TTY, and
  // opt-out via render prefs. Hooks run before the early return to keep order
  // stable. When disabled the hook returns the full text unchanged.
  const prefs = useRenderPrefs()
  const revealEnabled = prefs.streamReveal && Boolean(process.stdout.isTTY)
  const revealedText = usePacedReveal(
    inflight.text,
    revealEnabled,
    epoch === undefined ? {} : { epoch }
  )
  const hasThinking = inflight.thinking.length > 0
  const hasText = inflight.text.length > 0
  const hasTools = inflight.tools.length > 0
  const toolRuns = React.useMemo(
    () => (hasTools ? groupContextRuns(inflight.tools, verbose) : []),
    [hasTools, inflight.tools, verbose]
  )
  if (!hasThinking && !hasText && !hasTools && pending.length === 0) return null
  const renderCell = (cell: Cell): React.ReactNode =>
    awaitingApproval && cell.kind === "tool" && cell.status === "running" ? (
      <Box key={cell.id} flexDirection="column">
        <Text color={theme.warning}>{t("inflight.waitingApproval")}</Text>
        <Text color={theme.muted}>{toolDetailLine(cell, columns)}</Text>
      </Box>
    ) : (
      <CellView key={cell.id} cell={cell} columns={columns} forceExpanded={verbose} />
    )
  const head = (
    <>
      {/* Tools come first, and the reducer commits them first too. Reasoning
          and answer text only sit here alongside a tool once that tool has
          already started, because a tool call flushes both — so anything below
          arrived after the cards above it. Painting reasoning on top (which is
          what this did) made every finished tool card jump over it the moment
          the turn committed. */}
      {hasTools && (
        <Box flexDirection="column" marginBottom={1}>
          {/* Settled context reads fold into one summary row here too. The
              transcript has always folded them once the turn committed, so a
              turn that opened twelve files showed twelve cards while it ran and
              one line the moment it finished. The live region is where the
              flood actually hurts: it is on screen while the reader is trying
              to follow what the agent is doing. */}
          {toolRuns.map((run) =>
            run.kind === "group" ? (
              <ContextGroupView
                key={`context:${run.tools[0].id}`}
                tools={run.tools}
                columns={columns}
              />
            ) : (
              renderCell(run.cell)
            )
          )}
        </Box>
      )}
      {hasThinking && (
        <Box flexDirection="column">
          <Text>
            {awaitingApproval ? null : <ThinkingPulse />}
            <Text color={theme.thinking} italic>
              {" "}
              {awaitingApproval ? t("inflight.waitingApproval") : t("inflight.thinking")}
            </Text>
            {!verbose && (
              <Text color={theme.muted} dimColor>
                {" "}
                {t("inflight.expandHint")}
              </Text>
            )}
          </Text>
          {verbose && (
            <Text color={theme.thinking} dimColor>
              {inflight.thinking}
            </Text>
          )}
        </Box>
      )}
    </>
  )
  if (viewport) {
    return (
      <ViewportLive
        head={head}
        text={hasText ? revealedText : ""}
        pending={pending}
        renderCell={renderCell}
        columns={columns}
        viewport={viewport}
        onReplyMetrics={onReplyMetrics}
      />
    )
  }
  return (
    <Box flexDirection="column" marginBottom={1}>
      {head}
      {hasText && <Markdown raw={revealedText} streaming columns={columns} />}
      {pending.map(renderCell)}
    </Box>
  )
})

/**
 * The live region in the fullscreen viewport: the head (tool cards, the
 * reasoning indicator) and the settled pending cells are Ink cards, the reply
 * text — `inflight.text`, or an assistant cell streaming at the end of the
 * pending queue — is a {@link LiveReply}.
 *
 * A reply's first row is the region's start plus the height of the cards above
 * it. Those cards are measured after layout; they change when a tool settles,
 * not while a reply streams, so an append never waits for a measurement, and a
 * measurement one layout behind only shifts which rows mount by less than the
 * overscan.
 */
function ViewportLive({
  head,
  text,
  pending,
  renderCell,
  columns,
  viewport,
  onReplyMetrics,
}: {
  head: React.ReactNode
  text: string
  pending: readonly Cell[]
  renderCell: (cell: Cell) => React.ReactNode
  columns: number
  viewport: LiveViewport
  onReplyMetrics?: (id: string, metric: LiveReplyMetric | null) => void
}) {
  const headRef = React.useRef<DOMElement | null>(null)
  const headBox = useBoxMetrics(headRef)
  // Text that arrives while cells are queued streams into the last of them.
  const last = pending.at(-1)
  const streaming = last?.kind === "assistant" ? last : undefined
  const settledRef = React.useRef<DOMElement | null>(null)
  const untracked = React.useRef<DOMElement | null>(null)
  // Only that reply's first row needs the settled cells' box. The box sits
  // below the main reply, so its top moves with every row that reply streams:
  // tracking it regardless re-rendered this region, an extra Ink frame, per delta.
  const settledBox = useBoxMetrics(streaming ? settledRef : untracked)
  const settled = streaming ? pending.slice(0, -1) : pending
  const afterReply = settled[0] ?? streaming
  const rows = { top: viewport.top, rows: viewport.rows }
  return (
    <Box flexDirection="column" marginBottom={1}>
      <Box ref={headRef} flexDirection="column" flexShrink={0}>
        {head}
      </Box>
      {text ? (
        <LiveReply
          id={INFLIGHT_REPLY_ID}
          text={text}
          columns={columns}
          firstRow={viewport.startRow + headBox.height}
          viewport={rows}
          // The blank the committed cell gets before what follows it; the
          // region's own bottom margin stands in for the one after the turn.
          trailingBlank={afterReply !== undefined && needsBlankAfter(REPLY_CELL, afterReply)}
          onMetrics={onReplyMetrics}
        />
      ) : null}
      <Box ref={settledRef} flexDirection="column" flexShrink={0}>
        {settled.map(renderCell)}
      </Box>
      {streaming ? (
        <LiveReply
          id={streaming.id}
          text={streaming.raw}
          columns={columns}
          firstRow={
            viewport.startRow +
            (settledBox.hasMeasured ? settledBox.top + settledBox.height : headBox.height)
          }
          viewport={rows}
          trailingBlank={false}
          onMetrics={onReplyMetrics}
        />
      ) : null}
    </Box>
  )
}
