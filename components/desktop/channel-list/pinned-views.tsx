"use client"

import { useTranslations } from "next-intl"

import type { ConversationFilterViewModel } from "@/components/chat/conversation-filter-controls"
import {
  ConversationPinnedViews,
  ConversationViewIcon,
} from "@/components/chat/conversation-pinned-views"
import { SidebarRow } from "@/components/shell/sidebar-row"

/**
 * The pinned views as sidebar rows, between "New conversation" and the search
 * field: a place that never moves with the filter chips below it. Past five
 * they scroll, so the conversations keep the height.
 */
export function ChannelListPinnedViews({ model }: { model: ConversationFilterViewModel }) {
  const t = useTranslations("conversationFilters")
  return (
    <ConversationPinnedViews
      model={model}
      orientation="vertical"
      testId="channel-list-pinned-views"
      className="flex max-h-[8.75rem] shrink-0 flex-col overflow-y-auto px-2"
    >
      {({ view, label, pressed, title, onPress }) => (
        <SidebarRow
          active={pressed !== false}
          current={false}
          highlightGroup="sidebar-pinned-view"
          aria-pressed={pressed}
          title={title}
          onClick={onPress}
          icon={<ConversationViewIcon view={view} />}
          label={label}
          trailing={
            pressed === "mixed" ? (
              <span className="text-2xs text-muted-foreground">{t("views.modified")}</span>
            ) : null
          }
          // WKWebView selects the word under a right click.
          className="shrink-0 select-none"
          testId={`channel-list-pinned-view-${view.id}`}
        />
      )}
    </ConversationPinnedViews>
  )
}
