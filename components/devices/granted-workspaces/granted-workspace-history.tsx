"use client"

import { useEffect, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import {
  readGrantedHistory,
  type GrantedHistoryPage,
  type GrantedHistoryRow,
} from "@/lib/devices/workspace-grants"

interface HistoryProps {
  workspaceId: string
  read?: typeof readGrantedHistory
}

/** This view never installs a chat runtime, writes to Dexie or marks a thread read. */
export function GrantedWorkspaceHistory({ workspaceId, read = readGrantedHistory }: HistoryProps) {
  const t = useTranslations("devices.grantedWorkspaces.history")
  const [session, setSession] = useState<GrantedHistoryRow | null>(null)
  return (
    <section aria-label={t("title")} className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex items-center gap-2">
        {session && (
          <Button size="sm" variant="outline" onClick={() => setSession(null)}>
            {t("back")}
          </Button>
        )}
        <h2 className="truncate font-medium">
          {session ? session.text || t("untitled", { id: session.id.slice(-8) }) : t("title")}
        </h2>
      </div>
      <p className="text-xs text-muted-foreground">{t("scope")}</p>
      <HistoryPage
        key={session?.id ?? ""}
        workspaceId={workspaceId}
        sessionId={session?.id ?? null}
        read={read}
        onOpen={setSession}
      />
    </section>
  )
}

function HistoryPage({
  workspaceId,
  sessionId,
  read,
  onOpen,
}: Required<HistoryProps> & {
  sessionId: string | null
  onOpen: (item: GrantedHistoryRow) => void
}) {
  const t = useTranslations("devices.grantedWorkspaces.history")
  const format = useFormatter()
  const [page, setPage] = useState<GrantedHistoryPage>({ items: [] })
  const [request, setRequest] = useState<{ token?: string }>({})
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading")
  useEffect(() => {
    let active = true
    void read(workspaceId, sessionId, request.token)
      .then((next) => {
        if (!active) return
        setPage((previous) => {
          if (!request.token) return next
          // The list is ordered by latest activity. A moving conversation may
          // straddle two pages while the device is connected.
          const byId = new Map(previous.items.map((row) => [row.id, row]))
          for (const row of next.items) byId.set(row.id, row)
          return { ...next, items: Array.from(byId.values()) }
        })
        setStatus("ready")
      })
      .catch(() => {
        if (!active) return
        setPage({ items: [] })
        setStatus("failed")
      })
    return () => {
      active = false
    }
  }, [read, workspaceId, sessionId, request])
  const load = (token?: string) => {
    setStatus("loading")
    setRequest({ token })
  }
  if (status === "failed")
    return (
      <div role="alert" className="space-y-2">
        <p>{t("unavailable")}</p>
        <Button variant="outline" size="sm" onClick={() => load()}>
          {t("retry")}
        </Button>
      </div>
    )
  return (
    <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
      {status === "ready" && page.items.length === 0 && (
        <p>{sessionId ? t("noText") : t("empty")}</p>
      )}
      {page.items.map((item) => {
        const when = format.dateTime(new Date(item.at), { dateStyle: "medium", timeStyle: "short" })
        if (!item.role)
          return (
            <button
              key={item.id}
              type="button"
              className="flex w-full flex-col gap-1 rounded-md border px-3 py-2 text-left hover:bg-accent"
              onClick={() => onOpen(item)}
            >
              <span className="line-clamp-2 break-all text-sm font-medium">
                {item.text || t("untitled", { id: item.id.slice(-8) })}
              </span>
              <span className="text-xs text-muted-foreground">{when}</span>
            </button>
          )
        return (
          <article key={item.id} className="space-y-1 rounded-md border p-3">
            <div className="flex gap-2 text-xs text-muted-foreground">
              <span>{item.role === "user" ? t("user") : t("assistant")}</span>
              <span>{when}</span>
            </div>
            <p className="text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{item.text}</p>
          </article>
        )
      })}
      {status === "loading" ? (
        <p role="status">{t("loading")}</p>
      ) : (
        page.nextPageToken && (
          <Button size="sm" variant="outline" onClick={() => load(page.nextPageToken)}>
            {t("more")}
          </Button>
        )
      )}
    </div>
  )
}
