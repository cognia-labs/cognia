"use client"

/**
 * IM notify for the conversation the welcome starts: a bell that arms it, and
 * a "…" panel for where the ping lands and on which events.
 *
 * It is a flag on the new conversation, not part of where it runs, so it sits
 * in the welcome composer's More menu (ADR-0270 §6) rather than in the context
 * bar's sentence. Backed by `useImNotifyStore`; the shell arms the created
 * conversation, and `ImNotifyInitializer` pushes the pings.
 */

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { BellIcon, BellOffIcon, EllipsisIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import {
  listNotifyConversations,
  useImNotifyStore,
  type ImNotifyEvent,
  type NotifyConversation,
} from "@/stores/chat/im-notify-store"
import { cn } from "@/lib/utils"

const NOTIFY_EVENTS: readonly ImNotifyEvent[] = ["done", "error", "attention"]

const NOTIFY_EVENT_KEYS: Record<ImNotifyEvent, string> = {
  done: "notifyOn.done",
  error: "notifyOn.error",
  attention: "notifyOn.attention",
}

/** Chip-quiet trigger for the channel Select: no border, muted text, hover fill. */
const QUIET_SELECT_TRIGGER =
  "h-7 w-auto min-w-0 gap-1.5 rounded-md border-0 bg-transparent px-2 text-xs font-normal text-muted-foreground shadow-none hover:bg-muted/70 hover:text-foreground focus-visible:ring-1 dark:bg-transparent dark:hover:bg-muted/60 [&_svg]:size-3.5"

/** The bound IM conversations a ping can land in. */
function useNotifyConversations(): NotifyConversation[] {
  const [conversations, setConversations] = useState<NotifyConversation[]>([])
  useEffect(() => {
    let alive = true
    void listNotifyConversations().then(
      (list) => {
        if (alive) setConversations(list)
      },
      () => undefined
    )
    return () => {
      alive = false
    }
  }, [])
  return conversations
}

function NotifyToggle() {
  const t = useTranslations("chat.empty.contextBar")
  const enabled = useImNotifyStore((s) => s.enabled)
  const setEnabled = useImNotifyStore((s) => s.setEnabled)
  return (
    <button
      type="button"
      aria-label={t("notifyImDone")}
      aria-pressed={enabled}
      onClick={() => setEnabled(!enabled)}
      data-testid="im-notify-toggle"
      className="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
    >
      {/* The state swap mounts a fresh icon element, so the ring/mute
          animation re-fires on every toggle — not just the click path, the
          "…" panel's Switch lands here too. */}
      {enabled ? (
        <BellIcon aria-hidden className="im-bell-ring size-3.5 shrink-0 text-primary" />
      ) : (
        <BellOffIcon aria-hidden className="im-bell-mute size-3.5 shrink-0" />
      )}
      <span className="whitespace-nowrap">{t("notifyIm")}</span>
    </button>
  )
}

/** Which bound IM conversation the ping lands in — `null` = auto. */
function NotifyChannelSelect({ conversations }: { conversations: NotifyConversation[] }) {
  const t = useTranslations("chat.empty.contextBar")
  const tPlatform = useTranslations("inbox.platformBadge.names")
  const enabled = useImNotifyStore((s) => s.enabled)
  const conversationKey = useImNotifyStore((s) => s.conversationKey)
  const setConversationKey = useImNotifyStore((s) => s.setConversationKey)
  // A chat name is what tells two chats of one bot apart.
  const nameOf = (c: NotifyConversation) =>
    c.title ? `${c.title} · ${c.adapterName}` : `${c.adapterName} · ${tPlatform(c.platform)}`
  const auto = conversations[0]
  // Still what the user picked, so it stays shown, and says why nothing arrives.
  const unavailable =
    conversationKey !== null && !conversations.some((c) => c.conversationKey === conversationKey)
  return (
    <Select
      value={conversationKey ?? "auto"}
      onValueChange={(v) => setConversationKey(v === "auto" ? null : v)}
      disabled={!enabled || (conversations.length === 0 && !unavailable)}
    >
      <SelectTrigger
        size="sm"
        className={QUIET_SELECT_TRIGGER}
        aria-label={t("notifyChannel")}
        data-testid="im-notify-channel"
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent align="start">
        <SelectItem value="auto">
          {auto ? t("notifyChannelAutoNamed", { name: nameOf(auto) }) : t("notifyChannelAuto")}
        </SelectItem>
        {conversations.map((c) => (
          <SelectItem key={c.conversationKey} value={c.conversationKey}>
            {nameOf(c)}
          </SelectItem>
        ))}
        {unavailable ? (
          <SelectItem value={conversationKey}>{t("notifyChannelUnavailable")}</SelectItem>
        ) : null}
      </SelectContent>
    </Select>
  )
}

/** The labelled form rows inside the "…" panel. */
function NotifyPanelBody({ conversations }: { conversations: NotifyConversation[] }) {
  const t = useTranslations("chat.empty.contextBar")
  const enabled = useImNotifyStore((s) => s.enabled)
  const setEnabled = useImNotifyStore((s) => s.setEnabled)
  const events = useImNotifyStore((s) => s.events)
  const toggleEvent = useImNotifyStore((s) => s.toggleEvent)
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <span className="w-20 shrink-0 text-xs text-muted-foreground">{t("notifyIm")}</span>
        <Switch checked={enabled} onCheckedChange={setEnabled} aria-label={t("notifyImDone")} />
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="w-20 shrink-0 text-xs text-muted-foreground">{t("notifyChannel")}</span>
        <div className="flex min-w-0 flex-1 justify-end">
          <NotifyChannelSelect conversations={conversations} />
        </div>
      </div>
      {conversations.length === 0 ? (
        <p className="text-[11px] leading-relaxed text-muted-foreground/80">
          {t("notifyNoChannels")}
        </p>
      ) : null}
      {/* Three chips don't fit beside a left label — this row stacks. */}
      <div className="flex flex-col gap-1.5">
        <span className="text-xs text-muted-foreground">{t("notifyWhen")}</span>
        <div
          role="group"
          aria-label={t("notifyWhen")}
          className={cn("flex flex-wrap gap-1", !enabled && "pointer-events-none opacity-50")}
        >
          {NOTIFY_EVENTS.map((event) => {
            const active = events[event]
            return (
              <Button
                key={event}
                type="button"
                size="sm"
                variant={active ? "secondary" : "ghost"}
                className="h-6 px-2 text-xs"
                aria-pressed={active}
                disabled={!enabled}
                onClick={() => toggleEvent(event)}
              >
                {t(NOTIFY_EVENT_KEYS[event])}
              </Button>
            )
          })}
        </div>
      </div>
      <p className="text-[11px] leading-relaxed text-muted-foreground/80">{t("appliesToNew")}</p>
    </div>
  )
}

export function ImNotifyControl() {
  const t = useTranslations("chat.empty.contextBar")
  const conversations = useNotifyConversations()
  return (
    <div className="flex items-center" data-testid="im-notify-control">
      <NotifyToggle />
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t("moreOptions")}
            data-testid="im-notify-options"
            className="flex h-7 items-center rounded-md px-2 text-xs text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground"
          >
            <EllipsisIcon aria-hidden className="size-3.5" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-80" data-testid="im-notify-panel">
          <NotifyPanelBody conversations={conversations} />
        </PopoverContent>
      </Popover>
    </div>
  )
}
