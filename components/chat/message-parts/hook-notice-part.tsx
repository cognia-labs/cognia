"use client"

// Renders the synthetic "hook notice" markers the adapter projects from the
// Rust hook runtime's `hook_fire` system event
// (`lib/chat/sdk-message-adapter.ts:appendHookNotice`). A consequential lifecycle hook —
// one that blocked an action, injected context, or warned — shows as a compact
// single-line row with a left status-colour bar, expanding to reveal the reason,
// injected-context summary, and any warnings. No-op fires never reach here (the
// Rust side emits nothing for them). The message list swaps these markers in for
// the normal MessageRenderer so they carry no avatar / actions / usage chrome.

import { useState, type ComponentType } from "react"
import { useTranslations } from "next-intl"
import { FileInputIcon, ShieldXIcon, TriangleAlertIcon, type LucideProps } from "lucide-react"
import type { UIMessage } from "ai"
import { isKnownHookEvent } from "@/lib/ai/agent/execution/hooks/event-catalog"
import type { HookNoticePartData } from "@/lib/ai/agent/execution/hooks/types"
import { ToolRowShell, type ToolDotStatus } from "@/components/chat/message-parts/tool-row"
import { cn } from "@/lib/utils"

// Canonical home is `lib/ai/agent/execution/hooks/types.ts`; re-exported here so existing
// consumers (message-renderer, tests) keep importing it from the renderer.
export type { HookNoticePartData } from "@/lib/ai/agent/execution/hooks/types"

/** True when a message is a synthetic hook-notice marker. */
export function isHookNoticeMessage(message: UIMessage): boolean {
  return (
    message.role === "system" &&
    message.parts.length === 1 &&
    (message.parts[0] as { type?: string }).type === "hook-notice"
  )
}

// Status-keyed visuals: the shared status-dot colour, a leading icon
// (coloured), and the outcome pill. The icon makes the outcome legible at a
// glance before reading.
interface OutcomeStyle {
  dot: ToolDotStatus
  icon: string
  pill: string
  Icon: ComponentType<LucideProps>
}
const OUTCOME_STYLES: Record<HookNoticePartData["outcome"], OutcomeStyle> = {
  blocked: {
    dot: "error",
    icon: "text-destructive",
    pill: "bg-destructive/10 text-destructive",
    Icon: ShieldXIcon,
  },
  context: {
    dot: "info",
    icon: "text-primary",
    pill: "bg-primary/10 text-primary",
    Icon: FileInputIcon,
  },
  warning: {
    dot: "warning",
    icon: "text-warning-ink",
    pill: "bg-warning/10 text-warning-ink",
    Icon: TriangleAlertIcon,
  },
}

/**
 * Message-level marker — the built-in agent projects a hook fire as a whole
 * `role:"system"` message (see `lib/chat/sdk-message-adapter.ts:appendHookNotice`), routed
 * here by `message-list.tsx`. Delegates to the shared row.
 */
export function HookNoticeMarker({ message }: { message: UIMessage }) {
  return <HookNoticeRow data={message.parts[0] as unknown as HookNoticePartData} />
}

/**
 * Shared hook-notice row, used both by the message-level marker (built-in agent)
 * and as an inline `hook-notice` part (external agents, via
 * `message-renderer.tsx`'s renderPart). Same visual treatment in both places.
 */
export function HookNoticeRow({ data: part }: { data: HookNoticePartData }) {
  const t = useTranslations("chat.hookNotice")
  const tHooks = useTranslations("hooks")
  const [open, setOpen] = useState(false)
  const styles = OUTCOME_STYLES[part.outcome] ?? OUTCOME_STYLES.warning
  const OutcomeIcon = styles.Icon

  // Every recognised event now has a localized label (single catalog source);
  // a genuinely unknown future id still falls back to its raw value.
  const eventLabel = isKnownHookEvent(part.event)
    ? tHooks(`events.${part.event}.label`)
    : part.event
  // A block the host had to deliver to an external agent and could not: the
  // hook's decision stands, but it did not reach the agent — the turn was
  // stopped instead. Never read as an ordinary block that took effect.
  const notDelivered = part.outcome === "blocked" && part.enforcement === "failed"
  // A block or context on an event the agent only reports to hooks: shown as
  // observed, never as something that took effect (F07).
  const observedOnly = part.outcome !== "warning" && part.enforcement === "observed"
  const outcomeLabel = notDelivered
    ? t("outcome.blockNotDelivered")
    : observedOnly
      ? t("outcome.observed")
      : t(`outcome.${part.outcome}`)
  const hasBody =
    notDelivered ||
    observedOnly ||
    Boolean(part.block) ||
    Boolean(part.additionalContext) ||
    part.warnings.length > 0

  return (
    <ToolRowShell
      className="my-2"
      status={styles.dot}
      open={open}
      onToggle={() => setOpen((v) => !v)}
      ariaLabel={t("toggle")}
      testId={
        notDelivered
          ? "hook-notice-block-not-delivered"
          : observedOnly
            ? "hook-notice-observed"
            : `hook-notice-${part.outcome}`
      }
      lead={<span className="shrink-0 text-xs font-medium text-foreground/80">{eventLabel}</span>}
      icon={<OutcomeIcon className={cn("size-3.5 shrink-0", styles.icon)} aria-hidden />}
      target={
        part.toolName ? (
          <span
            className="min-w-0 flex-1 truncate rounded bg-muted/60 px-1 py-0.5 font-mono text-2xs text-muted-foreground"
            data-testid="hook-notice-tool"
          >
            {part.toolName}
          </span>
        ) : (
          <span className="flex-1" />
        )
      }
      meta={
        <span
          className={cn("shrink-0 rounded px-1.5 py-0.5 text-2xs font-medium", styles.pill)}
          data-testid="hook-notice-outcome"
        >
          {outcomeLabel}
        </span>
      }
    >
      {hasBody ? (
        <div className="mb-1 flex flex-col gap-1 border-l pl-3 pt-1 text-xs text-muted-foreground">
          {notDelivered ? (
            <div className="text-destructive" data-testid="hook-notice-not-delivered">
              {t("section.notDelivered")}
            </div>
          ) : null}
          {observedOnly ? (
            <div data-testid="hook-notice-observed-note">{t("section.observed")}</div>
          ) : null}
          {part.block ? (
            <div data-testid="hook-notice-reason">
              <span className="font-medium text-foreground/80">{t("section.reason")}</span>{" "}
              {part.block}
            </div>
          ) : null}
          {part.additionalContext ? (
            <div data-testid="hook-notice-context">
              <span className="font-medium text-foreground/80">{t("section.context")}</span>{" "}
              <span className="line-clamp-3 break-words align-top">{part.additionalContext}</span>
            </div>
          ) : null}
          {part.warnings.length > 0 ? (
            <ul className="flex flex-col gap-0.5" data-testid="hook-notice-warnings">
              {part.warnings.map((w, i) => (
                <li key={i} className="flex items-start gap-1 text-warning-ink">
                  <span aria-hidden>⚠</span>
                  <span className="break-words">{w}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </ToolRowShell>
  )
}

export default HookNoticeMarker
