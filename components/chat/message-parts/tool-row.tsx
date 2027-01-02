"use client"

/**
 * Shared primitives for the inline tool-call rows (`TerminalToolPart`,
 * `FileToolPart`) and the activity-group header: a single status dot, a
 * compact hover copy button, and the theme-matched expansion block that nests
 * under a row. Kept tiny on purpose — the row language is "status dot +
 * mono target + meta + chevron", and every consumer composes it the same way.
 */

import { Surface } from "@/components/surface/surface"
import { memo, type ReactNode } from "react"
import { CheckIcon, ChevronRightIcon, CopyIcon } from "lucide-react"
import type { ToolUIPart } from "ai"

import { Button } from "@/components/ui/button"
import { ReadingCollapse } from "@/components/chat/motion/motion-reveal"
import { useCopy } from "@/hooks/ui"
import { useTouchShell } from "@/hooks/ui/use-pointer"
import { HOVER_REVEAL_GROUP_BASE_CLASS } from "@/lib/ui/hover-reveal"
import { cn } from "@/lib/utils"

/** Aggregate states the activity-group header can collapse a run into. */
export type ToolDotStatus =
  ToolUIPart["state"] | "running" | "pending" | "complete" | "error" | "warning" | "info"

const STATUS_DOT: Record<ToolDotStatus, { className: string; breathe?: boolean }> = {
  "input-streaming": { className: "bg-muted-foreground/50" },
  "input-available": { className: "bg-info", breathe: true },
  "approval-requested": { className: "bg-warning", breathe: true },
  "approval-responded": { className: "bg-info" },
  "output-available": { className: "bg-success" },
  "output-denied": { className: "bg-orange-600 dark:bg-orange-500" },
  "output-error": { className: "bg-destructive" },
  // Aggregate aliases (ToolActivityGroup folds a run into one status).
  running: { className: "bg-info", breathe: true },
  error: { className: "bg-destructive" },
  pending: { className: "bg-muted-foreground/50" },
  complete: { className: "bg-success" },
  // Non-tool stream rows map their outcomes onto these aliases too: a hook
  // warning, an ungrounded claim, or a context injection is still one status
  // in the same dot language.
  warning: { className: "bg-warning" },
  info: { className: "bg-info" },
}

/**
 * Classes for a row's long single-line text — the mono target (a path, a
 * command, a pattern) and an upstream-provided title such as an external
 * agent's "Reading components/…/agent-preset-picker.tsx".
 *
 * Fine pointers keep the ellipsis (the row's `title` carries the full text on
 * hover). Touch has no hover, so on coarse pointers the text scrolls sideways
 * inside its own box instead — scrollbar hidden in every engine (Firefox's
 * `scrollbar-width`, WebKit/Blink's pseudo-element), with a short fade at the
 * end edge as the "there is more" hint and matching end padding so the last
 * characters can scroll clear of it. `min-w-0` is what lets the flex row
 * shrink the box at all; without it a long title pushes the row off-screen.
 */
export const TOOL_ROW_SCROLL_TEXT_CLASS = cn(
  "min-w-0 truncate",
  "pointer-coarse:overflow-x-auto pointer-coarse:overflow-y-hidden pointer-coarse:text-clip pointer-coarse:overscroll-x-contain pointer-coarse:pe-4",
  "pointer-coarse:[mask-image:linear-gradient(to_right,#000_calc(100%-1rem),transparent)]",
  "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
)

/**
 * A tool call's state as its `chat.agentFlow.status.*` key: the word a row's
 * accessible name carries, since its status dot is colour alone.
 */
export const TOOL_STATE_STATUS_KEY: Record<ToolUIPart["state"], string> = {
  "input-streaming": "pending",
  "input-available": "running",
  "approval-requested": "awaitingApproval",
  "approval-responded": "responded",
  "output-available": "completed",
  "output-denied": "denied",
  "output-error": "error",
}

/**
 * The result meta at a row's end ("3 lines", "+2 −1", an error's first line).
 * It may shrink, and never past 45% of the row: a long error used to keep its
 * whole width and squeeze the call's target down to a few letters, worst in a
 * subagent's narrower nested list. The target is what names the call.
 */
export const TOOL_ROW_META_CLASS = "min-w-0 max-w-[45%] truncate text-[11px]"

/** The breathing status dot every tool row leads with. */
export const ToolStatusDot = memo(function ToolStatusDot({
  status,
  className,
}: {
  status: ToolDotStatus
  className?: string
}) {
  const dot = STATUS_DOT[status]
  return (
    <span
      className={cn(
        "size-1.5 shrink-0 rounded-full",
        dot.className,
        dot.breathe && "animate-pulse",
        className
      )}
      aria-hidden
    />
  )
})

/** Icon button that copies `value`; shows a check briefly after a write. */
export const InlineCopyButton = memo(function InlineCopyButton({
  value,
  label,
  testId,
}: {
  value: string
  label: string
  testId?: string
}) {
  const { copy, copied } = useCopy()
  const Icon = copied ? CheckIcon : CopyIcon
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-6 text-muted-foreground hover:text-foreground"
      aria-label={label}
      title={label}
      data-testid={testId}
      onClick={(e) => {
        e.stopPropagation()
        void copy(value)
      }}
    >
      <Icon className="size-3" />
    </Button>
  )
})

/**
 * The shared row chrome every inline tool call composes — status dot + lead
 * (`$` prompt or coloured verb) + optional icon + mono target + badges + meta
 * + trailing chevron, with hover-revealed actions and the collapse that nests
 * the body under the row. `TerminalToolPart`, `FileToolPart` and
 * `StructuredToolPart` all render through this so the message stream keeps a
 * single row language and the variants can never drift.
 */
export function ToolRowShell({
  status,
  open = false,
  onToggle,
  ariaLabel,
  title,
  testId,
  toggleTestId,
  dataKind,
  dataStatus,
  className,
  lead,
  showDot = true,
  icon,
  target,
  badges,
  meta,
  actions,
  children,
}: {
  status: ToolDotStatus
  open?: boolean
  onToggle?: () => void
  ariaLabel: string
  /** Hover tooltip on the row — usually the untruncated target text. */
  title?: string
  testId: string
  /** Test id for the toggle button itself (defaults to `${testId}-toggle`). */
  toggleTestId?: string
  dataKind?: string
  /** Overrides `data-status` on the root when the raw domain status differs
      from the mapped dot status (e.g. subagent states). */
  dataStatus?: string
  /** Extra classes on the outermost wrapper (stream spacing like `my-2`). */
  className?: string
  /**
   * The element right after the dot: `$` prompt or coloured verb label.
   * Omitted when the target already says what the row is (the reasoning row's
   * "Thought for 3 seconds" would otherwise repeat a THINK verb before it).
   */
  lead?: ReactNode
  /**
   * The status dot before the lead. Defaults on; the reasoning row turns it off
   * because its shimmering label already carries the live/settled state.
   */
  showDot?: boolean
  /** Icon between the lead and the target (file-type glyph, globe, …). */
  icon?: ReactNode
  /** The mono target; may wrap a `Shimmer` while the call runs. */
  target?: ReactNode
  badges?: ReactNode
  /** Right-aligned result/status meta text. */
  meta?: ReactNode
  /** Hover-revealed action buttons (copy / open / review). */
  actions?: ReactNode
  children?: ReactNode
}) {
  const isReasoning = dataKind === "reasoning"
  // A finger has no hover to reveal the actions with, and drawn over the row
  // they would hide its result text for good. On touch they sit in the open:
  // at the top of the expanded body, or after the meta on a row with no body
  //.
  const touchShell = useTouchShell()
  const actionsInBody = touchShell && actions != null && children != null
  const actionsInFlow = touchShell && actions != null && children == null
  return (
    <div
      className={cn("group/trow not-prose", className)}
      data-testid={testId}
      data-kind={dataKind}
      data-status={dataStatus ?? status}
    >
      <div
        data-tool-row
        className={cn(
          // Rows stack, so a touch floor grows the row rather than reaching
          // into its neighbours with an invisible hit area.
          "relative flex items-center gap-1 rounded-md px-1.5 py-[calc(--spacing(1)*var(--cs-pad,1))] transition-colors pointer-coarse:min-h-11",
          isReasoning ? "text-muted-foreground hover:text-foreground" : "hover:bg-muted/50"
        )}
      >
        {(() => {
          // No body → the row is a static status line: no chevron to expand
          // nothing, and no button semantics the click could never satisfy.
          const inner = (
            <>
              {showDot ? <ToolStatusDot status={status} /> : null}
              {lead}
              {icon}
              {target}
              {badges}
              {meta}
              {children != null ? (
                <ChevronRightIcon
                  className={cn(
                    "ml-auto size-3.5 shrink-0 transition-transform",
                    !isReasoning && "text-muted-foreground",
                    open && "rotate-90"
                  )}
                  aria-hidden
                />
              ) : null}
            </>
          )
          return children != null ? (
            <button
              type="button"
              onClick={onToggle}
              aria-expanded={open}
              aria-label={ariaLabel}
              title={title}
              data-testid={toggleTestId ?? `${testId}-toggle`}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
            >
              {inner}
            </button>
          ) : (
            <div
              className="flex min-w-0 flex-1 items-center gap-2"
              aria-label={ariaLabel}
              title={title}
              data-testid={toggleTestId ?? `${testId}-toggle`}
            >
              {inner}
            </div>
          )
        })()}
        {actionsInFlow ? (
          <div
            className="touch-hit-each flex shrink-0 items-center gap-0.5"
            data-testid="tool-row-actions"
            data-placement="inline"
          >
            {actions}
          </div>
        ) : actions && !actionsInBody ? (
          // Absolutely anchored left of the chevron so every row's ▸ keeps the
          // same right edge — in-flow actions used to push the chevron ~24px
          // left on rows that had them. Tool rows use a muted chip to cover
          // the meta text while hovered.
          <div
            className={cn(
              "absolute right-6 top-1/2 flex -translate-y-1/2 items-center gap-0.5 rounded-md px-0.5",
              !isReasoning && "bg-muted",
              HOVER_REVEAL_GROUP_BASE_CLASS,
              "group-hover/trow:opacity-100"
            )}
            data-testid="tool-row-actions"
            data-placement="overlay"
          >
            {actions}
          </div>
        ) : null}
      </div>
      {children != null ? (
        <ReadingCollapse open={open}>
          <div className="ml-[15px]">
            {actionsInBody ? (
              <div
                className="touch-hit-each flex items-center justify-end gap-0.5 pb-1"
                data-testid="tool-row-actions"
                data-placement="body"
              >
                {actions}
              </div>
            ) : null}
            {children}
          </div>
        </ReadingCollapse>
      ) : null}
    </div>
  )
}

/**
 * The theme-matched block that nests under an expanded tool row: bordered,
 * left-railed, `bg-muted` surface (light *and* dark theme — the message stream
 * stays consistent instead of dropping a dark console into light chats).
 * Carries a slim uppercase header (label + optional copy affordance) above a
 * scrollable mono body.
 */
export function ToolRowBlock({
  label,
  copyValue,
  copyLabel,
  testId,
  streaming,
  mono = true,
  error = false,
  children,
}: {
  label: string
  /** When set, the header shows an inline copy button for this payload. */
  copyValue?: string
  copyLabel?: string
  testId?: string
  streaming?: boolean
  /** Set false for prose content (diffs still keep their own mono styling). */
  mono?: boolean
  /** Tints the label red — the generic body uses it for the error payload. */
  error?: boolean
  children: React.ReactNode
}) {
  return (
    <Surface
      className={cn(
        "mt-0.5 mb-1 overflow-hidden rounded-md border border-l-2 bg-muted/40 text-xs",
        error && "border-destructive/40",
        mono && "font-mono"
      )}
      data-testid={testId}
      data-streaming={streaming || undefined}
    >
      <div
        className={cn(
          "flex items-center justify-between gap-2 border-b px-2 py-0.5 text-2xs uppercase tracking-wide",
          error ? "text-destructive" : "text-muted-foreground"
        )}
      >
        <span className="min-w-0 truncate">{label}</span>
        {copyValue ? (
          <InlineCopyButton
            value={copyValue}
            label={copyLabel ?? label}
            testId={testId ? `${testId}-copy` : undefined}
          />
        ) : null}
      </div>
      <div className="max-h-56 overflow-auto">{children}</div>
    </Surface>
  )
}
