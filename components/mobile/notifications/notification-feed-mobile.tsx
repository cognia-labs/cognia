"use client"

// Mobile notification center feed (ADR-0042) — the touch entry point. Renders
// the unified active feed full-width with always-visible row menus (no hover on
// touch), a mark-all-read action, and a refresh button (the store is reactive,
// but refresh re-surfaces snooze-elapsed rows). Reuses NotificationItem.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ArchiveIcon,
  BellOffIcon,
  CheckCheckIcon,
  InboxIcon,
  ListFilterIcon,
  RefreshCwIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useNotifications } from "@/hooks/notifications/use-notifications"
import { openNotificationRecord } from "@/lib/companion/push-host"
import { listNotifications } from "@/lib/db/notifications"
import {
  dispatchNotificationCommand,
  notificationActionFailureMessageKey,
  type NotificationCommandDispatchResult,
} from "@/lib/notifications/action-registry"
import { cn } from "@/lib/utils"
import {
  NOTIFICATION_SOURCES,
  type NotificationRecord,
  type NotificationSource,
} from "@/types/notifications"
import { NotificationItem } from "@/components/notifications/notification-item"

const PAGE_SIZE = 20

export function NotificationFeedMobile() {
  const t = useTranslations("notificationCenter")
  const router = useRouter()
  const {
    items,
    markVisibleSeen,
    markRead,
    markDone,
    restore,
    markAllRead,
    snooze,
    remove,
    sourceFilter,
    setSourceFilter,
    refresh,
  } = useNotifications()

  const [showDone, setShowDone] = useState(false)
  const [doneItems, setDoneItems] = useState<NotificationRecord[]>([])
  const [shownCount, setShownCount] = useState(PAGE_SIZE)

  const viewKey = `${showDone}|${sourceFilter ?? ""}`
  const [prevViewKey, setPrevViewKey] = useState(viewKey)
  if (viewKey !== prevViewKey) {
    setPrevViewKey(viewKey)
    setShownCount(PAGE_SIZE)
  }

  useEffect(() => {
    void refresh()
  }, [refresh])

  const filteredActiveItems = useMemo(
    () => items.filter((record) => !sourceFilter || record.source === sourceFilter),
    [items, sourceFilter]
  )

  // A rendered page extends below the phone viewport. Advance only rows
  // actually intersecting the screen, once per record and observer delivery.
  const listRef = useRef<HTMLDivElement>(null)
  const seen = useRef(new WeakSet<NotificationRecord>())
  useEffect(() => {
    const list = listRef.current
    if (!list || showDone) return
    const rows = new Map<Element, NotificationRecord>()
    const observer = new IntersectionObserver((entries) => {
      const visible: NotificationRecord[] = []
      for (const { target, isIntersecting } of entries) {
        const record = rows.get(target)
        if (!isIntersecting || !record || seen.current.has(record)) continue
        observer.unobserve(target)
        seen.current.add(record)
        visible.push(record)
      }
      if (!visible.length) return
      void markVisibleSeen(visible.map((record) => record.id)).catch(() => {
        for (const record of visible) seen.current.delete(record)
      })
    })
    filteredActiveItems.slice(0, shownCount).forEach((record, index) => {
      if (record.readState !== "unseen" || seen.current.has(record)) return
      const element = list.children[index]
      rows.set(element, record)
      observer.observe(element)
    })
    return () => {
      rows.clear()
      observer.disconnect()
    }
  }, [filteredActiveItems, markVisibleSeen, showDone, shownCount])

  const archivedLimit = Math.max(100, shownCount + PAGE_SIZE)
  const loadDone = useCallback(() => {
    void listNotifications({
      includeDone: true,
      readStates: ["done"],
      ...(sourceFilter ? { source: sourceFilter } : {}),
      limit: archivedLimit,
    }).then(setDoneItems)
  }, [archivedLimit, sourceFilter])

  useEffect(() => {
    if (!showDone) return
    loadDone()
  }, [showDone, loadDone])

  const open = (record: NotificationRecord) => {
    openNotificationRecord(record, markRead, (href) => router.push(href))
  }

  // Same rule as the desktop center: a named refusal is information, and the
  // record stays unread because the click changed nothing.
  const reportActionFailure = (result: NotificationCommandDispatchResult) => {
    const key = notificationActionFailureMessageKey(result)
    if (key === "actionFailed") toast.error(t("center.actionFailed"))
    else toast.info(t(`center.${key}`))
  }

  const runAction = async (
    record: NotificationRecord,
    command: string,
    args?: Record<string, unknown>
  ): Promise<boolean> => {
    try {
      const res = await dispatchNotificationCommand({
        notificationId: record.id,
        command,
        args,
      })
      if (res && res.ok === false) {
        reportActionFailure(res)
        return false
      }
      await markRead(record.id)
      return true
    } catch {
      toast.error(t("center.actionFailed"))
      return false
    }
  }

  const handleRestore = (id: string) => {
    if (typeof restore !== "function") return
    void Promise.resolve(restore(id)).then(loadDone)
  }

  const handleRemove = (id: string) => {
    void Promise.resolve(remove(id)).then(() => {
      if (showDone) loadDone()
    })
  }

  const visible = showDone
    ? doneItems.filter((r) => !sourceFilter || r.source === sourceFilter)
    : filteredActiveItems
  const paged = visible.slice(0, shownCount)
  const remaining = Math.max(0, visible.length - paged.length)

  return (
    <div className="flex flex-col" data-testid="notification-feed-mobile">
      {/* No heading of its own. This feed renders on exactly one page, whose
          sticky header already says "Notifications", and the section under it
          said it a third time. The controls keep their aria labels. */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-1 pb-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <div className="flex items-center overflow-hidden rounded-lg bg-muted p-0.5">
            <Button
              size="sm"
              variant="ghost"
              className={cn(
                "h-7 gap-1 rounded-md px-2 text-xs shadow-none",
                !showDone && "bg-background text-foreground shadow-(--elevation-1) hover:bg-background"
              )}
              aria-pressed={!showDone}
              onClick={() => setShowDone(false)}
            >
              <InboxIcon className="size-3.5 shrink-0" />
              <span>{t("center.active")}</span>
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className={cn(
                "h-7 gap-1 rounded-md px-2 text-xs shadow-none",
                showDone && "bg-background text-foreground shadow-(--elevation-1) hover:bg-background"
              )}
              aria-pressed={showDone}
              onClick={() => setShowDone(true)}
            >
              <ArchiveIcon className="size-3.5 shrink-0" />
              <span>{t("center.archived")}</span>
            </Button>
          </div>

          {typeof setSourceFilter === "function" && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 px-2 text-xs font-normal"
                >
                  <ListFilterIcon className="size-3.5 shrink-0" />
                  <span className="truncate">
                    {sourceFilter ? t(`sources.${sourceFilter}`) : t("center.filterAll")}
                  </span>
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-40">
                <DropdownMenuCheckboxItem
                  checked={!sourceFilter}
                  onCheckedChange={() => setSourceFilter(undefined)}
                >
                  {t("center.filterAll")}
                </DropdownMenuCheckboxItem>
                {NOTIFICATION_SOURCES.map((s: NotificationSource) => (
                  <DropdownMenuCheckboxItem
                    key={s}
                    checked={sourceFilter === s}
                    onCheckedChange={() => setSourceFilter(s)}
                  >
                    {t(`sources.${s}`)}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>

        <div className="flex items-center gap-1">
          <Button
            size="icon"
            variant="ghost"
            className="size-8"
            aria-label={t("center.markAllRead")}
            disabled={showDone}
            onClick={() => void markAllRead()}
          >
            <CheckCheckIcon className="size-4" />
          </Button>
          <Button
            size="icon"
            variant="ghost"
            className="size-8"
            aria-label={t("center.refresh")}
            onClick={() => {
              if (showDone) loadDone()
              else void refresh()
            }}
          >
            <RefreshCwIcon className="size-4" />
          </Button>
        </div>
      </div>

      {visible.length === 0 ? (
        <div
          className="flex flex-col items-center gap-2 px-4 py-10 text-center text-sm text-muted-foreground"
          data-testid="notification-feed-empty"
        >
          <BellOffIcon className="size-6 opacity-50" aria-hidden />
          <span>{showDone ? t("center.emptyArchived") : t("center.empty")}</span>
        </div>
      ) : (
        <>
          <div ref={listRef} className="divide-y rounded-md border">
            {paged.map((record) => (
              <NotificationItem
                key={record.id}
                record={record}
                menuAlwaysVisible
                archived={showDone}
                onOpen={open}
                onMarkRead={(id) => void markRead(id)}
                onMarkDone={(id) => void markDone(id)}
                onSnooze={(id, ms) => void snooze(id, ms)}
                onRemove={handleRemove}
                onRestore={handleRestore}
                onAction={runAction}
              />
            ))}
          </div>
          {remaining > 0 && (
            <div className="pt-2">
              <Button
                size="sm"
                variant="ghost"
                className="h-8 w-full text-xs text-muted-foreground"
                data-testid="notification-load-more"
                onClick={() => setShownCount((c) => c + PAGE_SIZE)}
              >
                {t("center.loadMore", { count: remaining })}
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
