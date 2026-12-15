import React from "react"
import { Box, Text, type DOMElement } from "ink"

import { recordRenderer } from "../../runtime/render-diagnostics"
import { useCliTranslations } from "../../i18n"
import { Banner } from "../Banner"
import { ScrollView } from "../ScrollView"
import { Transcript } from "../Transcript"
import { VirtualizedTranscript } from "../VirtualizedTranscript"
import { Inflight } from "../Inflight"
import { WorkflowRunPanel } from "../WorkflowRunPanel"
import { contextPercent, totalSessionTokens } from "../../format/usage"
import { externalWithoutKnownWindow } from "../../format/status-bar"
import type { BackendIdentity } from "../../runtime/backend-identity"
import { VERSION } from "../../../version"
import type { Cell, TuiState } from "../../state/types"
import type { VirtualBlockMetric } from "../../state/virtual-block-index"
import type { ScrollController } from "../../hooks/useScroll"
import type { TranscriptCursor } from "../../hooks/useTranscriptCursor"
import type { TerminalLayoutBudget } from "../../layout/terminal-layout"

export interface TranscriptRegionProps {
  state: TuiState
  /** Effective layout: fullscreen shows a welcome banner + own scroll viewport;
   * scrollback prints the transcript into the terminal's native scrollback. */
  fullscreen: boolean
  /** Memoized welcome banner — the scrollback transcript header. */
  banner: React.ReactNode
  /** Who is actually answering. The fullscreen welcome uses the same resolved identity the
   * scrollback banner and the footer use — never the raw built-in config. */
  identity: BackendIdentity
  /** Active model id (catalog-resolved). Only used to price the built-in
   * context gauge; the displayed model comes from {@link identity}. */
  activeModel: string | undefined
  columns?: number
  /** Fullscreen scroll controller (no-op in scrollback mode). */
  scroll: ScrollController
  /** Content box of the scroll viewport, for click-to-expand row mapping. */
  scrollContentRef: React.RefObject<DOMElement | null>
  /** Find/click cursor — drives focus highlight + per-cell measurement. */
  cursor: TranscriptCursor
  /** `themePalette.muted` — colour of the "scrolled up" hint. */
  mutedColor: string
  /** Live ref telling whether a composer popup (/ or @) is open above the transcript (P21). */
  popupOpenRef?: React.RefObject<boolean>
  layout?: TerminalLayoutBudget
}

/**
 * Static tracks its append position by index, so removing a previously printed
 * header slot would skip the first user cell. Latch the slot for each replay;
 * a new session or replay mounts fresh and can omit an obsolete welcome.
 */
function ScrollbackTranscript(props: React.ComponentProps<typeof Transcript>) {
  const [hasHeaderSlot] = React.useState(() => Boolean(props.header))
  const [lastHeader, setLastHeader] = React.useState(props.header)
  // Keep startup identity current until the first user arrives. Afterwards the
  // existing slot retains its last content without shifting Static's indices.
  if (hasHeaderSlot && props.header !== undefined && props.header !== lastHeader) {
    setLastHeader(props.header)
  }
  const header = hasHeaderSlot ? <>{props.header ?? lastHeader}</> : undefined
  return <Transcript {...props} header={header} />
}

/** Cell fields that change how a cell is drawn, not what it says: an expand
 * or a background toggle reflows rows but adds nothing new to read. */
const PRESENTATION_FIELDS = new Set(["collapsed", "background"])

/** Whether `next` says something `prev` did not: a cell added, removed or
 * replaced, or any field other than a presentation toggle changed. */
function contentChanged(prev: readonly Cell[], next: readonly Cell[]): boolean {
  if (prev === next) return false
  if (prev.length !== next.length) return true
  return next.some((cell, i) => {
    const before = prev[i]
    if (cell === before) return false
    if (cell.id !== before.id) return true
    const a = before as unknown as Record<string, unknown>
    const b = cell as unknown as Record<string, unknown>
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].some(
      (key) => !PRESENTATION_FIELDS.has(key) && a[key] !== b[key]
    )
  })
}

/**
 * A number that changes only when the committed transcript's content changes.
 * The scroll controller counts "new" rows from content changes alone, so a
 * resize, expand or verbose toggle re-anchors the view without inflating it.
 */
function useContentRevision(cells: readonly Cell[]): number {
  const [tracked, setTracked] = React.useState({ cells, revision: 0 })
  if (tracked.cells === cells) return tracked.revision
  const revision = contentChanged(tracked.cells, cells) ? tracked.revision + 1 : tracked.revision
  setTracked({ cells, revision })
  return revision
}

/** History + live turn. Welcome is shown only before the first user message. */
export function TranscriptRegion({
  state,
  fullscreen,
  banner,
  identity,
  activeModel,
  columns = 80,
  scroll,
  scrollContentRef,
  cursor,
  mutedColor,
  popupOpenRef,
  layout = {
    tier: "full",
    bannerDensity: "full",
    showBanner: true,
    showMascot: true,
    showFooterHint: true,
    composerRows: 3,
  },
}: TranscriptRegionProps): React.ReactElement {
  const t = useCliTranslations("cliUiCommon")
  const hasUserMessage = state.cells.some((cell) => cell.kind === "user")
  const { match, reportMatchRow } = cursor
  const query = cursor.state.find?.query
  const contentRevision = useContentRevision(state.cells)
  const setBlockMetrics = scroll.setBlockMetrics
  const onBlockMetrics = React.useCallback(
    (blocks: readonly VirtualBlockMetric[]) => setBlockMetrics(blocks, contentRevision),
    [setBlockMetrics, contentRevision]
  )
  const awaitingApproval = state.overlay.kind === "permission"
  React.useEffect(() => {
    recordRenderer(fullscreen ? "virtualized" : "scrollback")
  }, [fullscreen])
  if (fullscreen) {
    return (
      <>
        {/* Once conversation starts, the footer already carries this status. */}
        {layout.showBanner && !hasUserMessage ? (
          <Banner
            version={VERSION}
            provider={identity.provider}
            {...(identity.model ? { model: identity.model } : {})}
            cwd={state.config.cwd}
            density={layout.bannerDensity}
            status={{
              mode: state.config.permissionMode,
              // Dropped when an external agent answers and no one has told us its
              // context window: the percentage would be derived from the built-in
              // provider's catalog window, which says nothing about that agent.
              // Same rule (and same helper) as the footer's `ctx` segment — this
              // welcome header must follow the same identity rule.
              ...(externalWithoutKnownWindow(state.config, state.modelMeta?.contextWindow)
                ? {}
                : {
                    contextPct: contextPercent(
                      state.usage,
                      activeModel,
                      state.modelMeta?.contextWindow
                    ),
                  }),
              sessionTokens: totalSessionTokens(state.sessionTotals),
            }}
          />
        ) : null}
        {/* Scrollable middle: history + the live turn, clipped to the space
            between the banner and the composer. The live turn is drawn by the
            virtualized transcript, right below the committed rows, so its
            streamed reply is windowed in the same coordinates as the history. */}
        <ScrollView
          offset={scroll.offset}
          pinned={scroll.following}
          onMeasure={scroll.measure}
          remeasureRef={scroll.remeasureRef}
          contentRef={scrollContentRef}
        >
          <VirtualizedTranscript
            cells={state.cells}
            width={columns}
            top={scroll.offset}
            viewportRows={scroll.viewportRows}
            verbose={state.verbose}
            onMetrics={onBlockMetrics}
            addressable={cursor.measuring}
            focusedCellId={
              (state.backtrack ? state.cells[state.backtrack.index]?.id : undefined) ??
              cursor.state.focusedCellId
            }
            revealCellId={match?.cellId ?? null}
            match={match && query ? { hit: match, query } : null}
            onMatchRow={reportMatchRow}
            clickActive={state.overlay.kind === "none"}
            popupOpenRef={popupOpenRef}
            live={(startRow) => (
              <Inflight
                inflight={state.inflight}
                pending={state.pendingCells}
                awaitingApproval={awaitingApproval}
                verbose={state.verbose}
                epoch={state.streamEpoch}
                columns={columns}
                viewport={{ startRow, top: scroll.offset, rows: scroll.viewportRows }}
                onReplyMetrics={scroll.reportLiveReply}
              />
            )}
          />
          <WorkflowRunPanel run={state.workflowRun} />
        </ScrollView>
        {/* Keep the hint's row while content overflows, including at the tail.
            Otherwise PageUp shrinks the viewport by one row and PageDown
            cannot return by the same amount. Tiny terminals need that row for
            transcript content and omit the hint in both scroll positions. */}
        {layout.tier !== "tiny" && (scroll.hidden.above > 0 || scroll.hidden.below > 0) && (
          <Box flexShrink={0} height={1}>
            {!scroll.atBottom && (
              <Text color={mutedColor} dimColor>
                {(scroll.hidden.below === 1
                  ? t("transcriptScroll.moreBelowOne")
                  : t("transcriptScroll.moreBelowMany", { count: scroll.hidden.below })) +
                  (scroll.newRowsBelow > 0
                    ? t("transcriptScroll.newCount", { count: scroll.newRowsBelow })
                    : "") +
                  t("transcriptScroll.jumpHint")}
              </Text>
            )}
          </Box>
        )}
      </>
    )
  }

  return (
    <>
      <ScrollbackTranscript
        key={`${state.sessionId}:${state.renderEpoch}`}
        cells={[...state.cells, ...state.pendingCells.filter((cell) => cell.kind === "todo")]}
        header={hasUserMessage ? undefined : banner}
        verbose={state.verbose}
        epoch={state.renderEpoch}
        replayMaxRows={state.config.render?.terminalResizeReplayMaxRows ?? 10_000}
        focusedCellId={state.backtrack ? (state.cells[state.backtrack.index]?.id ?? null) : null}
        columns={columns}
      />
      <Inflight
        inflight={state.inflight}
        pending={state.pendingCells.filter((cell) => cell.kind !== "todo")}
        awaitingApproval={awaitingApproval}
        verbose={state.verbose}
        epoch={state.streamEpoch}
        columns={columns}
      />
      <WorkflowRunPanel run={state.workflowRun} />
    </>
  )
}
