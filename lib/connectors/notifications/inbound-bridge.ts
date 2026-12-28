// Connector inbound → Notification Center bridge (ADR-0042). Turns each new
// message a person sent, once it is stored, into a center notification that
// opens that very message. The connectors' UI effect
// `inbound-notification-bridge` installs it in every window
// (`components/connectors/module.ui.ts`). Focus-aware: when the user is already
// viewing that conversation (and the window is focused), the OS channel is
// suppressed while the center still records — Slack/Notion behaviour.

import * as personalSinkHost from "@/lib/execution/personal-sink"
import type { NormalizedInboundEvent } from "@cognia/plugin-contract/types/connectors/event"
import type { NotificationChannel } from "@/types/notifications"
import { inboxMessageHref } from "@/lib/inbox/conversation-href"
import { onInboundMessageStored, type StoredInboundMessage } from "../inbox-relay/host-events"
import { isNotifiableInboundEvent as isNotifiable } from "../inbound-notifiability"
import { resolvePreferences } from "@/lib/notifications/preferences"
import { isViewingConversation } from "@/stores/inbox/active-conversation-store"
import { notify } from "@/lib/notifications/runtime"
import { useSettingsStore } from "@/stores/settings"

const PREVIEW_MAX = 140

function previewOf(text: string): string {
  const t = text.trim()
  return t.length > PREVIEW_MAX ? `${t.slice(0, PREVIEW_MAX - 1)}…` : t
}

export function buildConnectorNotification(
  event: NormalizedInboundEvent,
  stored: StoredInboundMessage
): {
  title: string
  body: string
  directed: boolean
  href: string
  groupKey: string
} {
  const who = event.sender?.displayName || "New message"
  const where = event.channel?.name
  const title = where ? `${who} · ${where}` : who
  const directed = event.mentions?.selfMentioned === true || event.channel?.kind === "private"
  return {
    title,
    body: previewOf(event.plainText),
    directed,
    href: inboxMessageHref(event.conversationKey, stored),
    groupKey: event.conversationKey,
  }
}

let dispose: (() => void) | null = null

/** Start turning new messages into notifications (idempotent). */
export function installConnectorNotificationBridge(): void {
  if (dispose) return
  dispose = onInboundMessageStored((event, stored) => {
    if (!isNotifiable(event)) return

    const prefs = resolvePreferences(useSettingsStore.getState().settings?.notificationPreferences)
    const { title, body, directed, href, groupKey } = buildConnectorNotification(event, stored)

    // Focus-aware OS suppression: this very chat is on screen → center+toast only.
    let channels: NotificationChannel[] | undefined
    if (
      prefs.connectorFocusAware &&
      isViewingConversation(event.conversationKey, stored.sessionId)
    ) {
      channels = ["center", "toast"]
    }

    void notify(
      {
        source: "connector",
        level: "info",
        title,
        body,
        directed,
        href,
        channels,
        dedupeKey: event.conversationKey,
        groupKey,
        sourceRef: { kind: "conversation", id: event.conversationKey },
      },
      {
        // A fresh human-authored inbound event is a direct person action,
        // not output of a Host run. Bot echoes were excluded above.
        personalContext: personalSinkHost.explicitHostPersonalSinkContext("typed-send"),
      }
    )
  })
}

export function __uninstallConnectorNotificationBridge(): void {
  dispose?.()
  dispose = null
}
