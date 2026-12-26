"use client"

import { useTranslations } from "next-intl"

import type { ConversationFilterViewModel } from "@/components/chat/conversation-filter-controls"
import {
  ConversationPinnedViews,
  ConversationViewIcon,
} from "@/components/chat/conversation-pinned-views"
import { cn } from "@/lib/utils"

/** The pinned views as one row of chips that scrolls sideways. A long press opens the menu. */
export function MobilePinnedViews({ model }: { model: ConversationFilterViewModel }) {
  const t = useTranslations("conversationFilters")
  return (
    <ConversationPinnedViews
      model={model}
      orientation="horizontal"
      testId="mobile-channel-pinned-views"
      // The scroller clips what sticks out of it, so its own padding is what
      // gives the 32px chips their 44px `touch-hit`.
      className="-mx-3 flex gap-1.5 overflow-x-auto px-3 py-1.5"
      menuItemClassName="min-h-11"
    >
      {({ view, label, pressed, title, onPress }) => (
        <button
          type="button"
          aria-pressed={pressed}
          title={title}
          onClick={onPress}
          data-testid={`mobile-channel-pinned-view-${view.id}`}
          className={cn(
            "touch-hit inline-flex h-8 shrink-0 select-none items-center gap-1.5 rounded-pill border px-3 text-xs transition-colors",
            pressed === false
              ? "border-border bg-muted/40 text-foreground"
              : "border-primary/40 bg-primary/15 text-primary"
          )}
        >
          <ConversationViewIcon view={view} className="size-3.5" />
          <span className="max-w-40 truncate">
            {pressed === "mixed" ? t("views.modifiedChip", { name: label }) : label}
          </span>
        </button>
      )}
    </ConversationPinnedViews>
  )
}
