"use client"

// Lists the share links the owner created (local Dexie mirror) with copy /
// open / revoke. Revoking calls the worker DELETE and flips the local row.

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { useLiveQuery } from "dexie-react-hooks"
import {
  CalendarClockIcon,
  ExternalLinkIcon,
  EyeIcon,
  MessageSquareIcon,
  PaperclipIcon,
  Trash2Icon,
} from "lucide-react"
import { CopyFeedbackIcon } from "@/components/shared/animated-action-icon"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { getSessionsByIds } from "@/lib/db/sessions"
import { getSharedLinkByCode, listSharedLinkSummaries } from "@/lib/db/shared-links"
import { formatBytes } from "@/lib/perf/backend/format"
import { revokeShareLink, getShareStats } from "@/lib/share/client"
import { extendShareLink } from "@/lib/share/renew"
import { openExternal } from "@/lib/tauri/opener"
import { FileShareRefusedError, type FileShareRefusal } from "@/lib/filespace/share-files"
import { copyTextToClipboard } from "@/hooks/ui/use-copy"
import { toast } from "sonner"
import { createLogger } from "@cognia/logging"

const log = createLogger("my-shares")

/** Links shown at first, and added by each "Show more". */
const PAGE_SIZE = 50

const REFUSAL_KEY: Record<FileShareRefusal, string> = {
  "public-snapshots-disabled": "files.refused.publicSnapshotsDisabled",
  "ttl-exceeds-policy": "files.refused.ttlExceedsPolicy",
  "shared-session-forbidden": "files.refused.sharedSessionForbidden",
  "shared-session-unavailable": "files.refused.sharedSessionUnavailable",
  "sensitive-not-confirmed": "files.refused.sensitiveNotConfirmed",
}

export function MySharesPanel() {
  const t = useTranslations("share.myShares")
  const tShare = useTranslations("share")
  const [limit, setLimit] = useState(PAGE_SIZE)
  // Reactive: revoking a link flips its Dexie row and this list re-renders.
  // One row past the page says whether there is more to show.
  const listed = useLiveQuery(() => listSharedLinkSummaries({ limit: limit + 1 }), [limit])
  const rows = listed?.slice(0, limit)
  const hasMore = (listed?.length ?? 0) > limit
  // The conversations links came from (ADR-0222), looked up by id so a
  // renamed conversation reads as it is now and a deleted one says so.
  // Includes both single-session (`sessionId`) and batch (`sessionIds`) links.
  const sourceKey = [
    ...new Set(
      rows?.flatMap((row) => [...(row.sessionId ? [row.sessionId] : []), ...(row.sessionIds ?? [])])
    ),
  ]
    .sort()
    .join("\n")
  const sourceTitles = useLiveQuery(async () => {
    const ids = sourceKey ? sourceKey.split("\n") : []
    const sessions = await getSessionsByIds(ids)
    return new Map(sessions.map((session) => [session.id, session.title]))
  }, [sourceKey])
  const [revoking, setRevoking] = useState<string | null>(null)
  const [renewing, setRenewing] = useState<string | null>(null)
  // Lazily fetched per-link view counts (avoid N network calls on mount).
  const [views, setViews] = useState<Record<string, number>>({})
  const [loadingStats, setLoadingStats] = useState<string | null>(null)
  const [copiedCode, setCopiedCode] = useState<string | null>(null)
  const copyResetRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (copyResetRef.current) clearTimeout(copyResetRef.current)
    },
    []
  )

  // The key that opens a link is read only for the link being used.
  const readFullUrl = async (code: string): Promise<string | null> => {
    try {
      const url = (await getSharedLinkByCode(code))?.url
      if (url?.includes("#")) return url
    } catch (err) {
      log.error("link-key-read-failed", { error: err instanceof Error ? err.message : String(err) })
    }
    toast.error(t("linkUnavailable"))
    return null
  }

  const onOpen = async (code: string) => {
    const url = await readFullUrl(code)
    if (!url) return
    try {
      await openExternal(url)
    } catch (err) {
      log.error("open-failed", { error: err instanceof Error ? err.message : String(err) })
      toast.error(t("openFailed"))
    }
  }

  const onCopy = async (code: string) => {
    const url = await readFullUrl(code)
    if (!url) return
    const ok = await copyTextToClipboard(url, { scope: "share", logger: log })
    if (!ok) return
    setCopiedCode(code)
    if (copyResetRef.current) clearTimeout(copyResetRef.current)
    copyResetRef.current = setTimeout(() => setCopiedCode(null), 1500)
    toast.success(t("copy"))
  }

  const onStats = async (code: string) => {
    setLoadingStats(code)
    try {
      const stats = await getShareStats(code)
      if (stats) setViews((prev) => ({ ...prev, [code]: stats.viewCount }))
      else toast.error(t("statsError"))
    } catch (err) {
      log.error("stats-failed", { error: err instanceof Error ? err.message : String(err) })
      toast.error(t("statsError"))
    } finally {
      setLoadingStats(null)
    }
  }

  // Request at least a week from now. The server preserves a later expiry
  // and clamps the requested window to its configured ceiling.
  const RENEW_SECONDS = 7 * 24 * 60 * 60
  const onRenew = async (code: string) => {
    setRenewing(code)
    try {
      const expiresAt = await extendShareLink(code, RENEW_SECONDS)
      toast.success(
        expiresAt !== undefined
          ? t("renewed", { date: new Date(expiresAt).toLocaleString() })
          : t("renewedUnknown")
      )
    } catch (err) {
      log.error("renew-failed", { error: err instanceof Error ? err.message : String(err) })
      toast.error(
        err instanceof FileShareRefusedError ? tShare(REFUSAL_KEY[err.reason]) : t("renewError")
      )
    } finally {
      setRenewing(null)
    }
  }

  const onRevoke = async (code: string) => {
    setRevoking(code)
    try {
      await revokeShareLink(code)
      toast.success(t("revokedToast"))
    } catch (err) {
      log.error("revoke-failed", { error: err instanceof Error ? err.message : String(err) })
      toast.error(t("revokeFailed"))
    } finally {
      setRevoking(null)
    }
  }

  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">{t("title")}</h3>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
      </div>

      {rows && rows.length === 0 && <p className="text-sm text-muted-foreground">{t("empty")}</p>}

      <ul className="space-y-2">
        {rows?.map((row) => (
          <li key={row.code} className="flex items-center gap-2 rounded-md border p-3">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-2">
                <span className="truncate text-sm font-medium">
                  {row.title || t(`kind.${row.kind}`)}
                </span>
                <Badge variant="secondary" className="shrink-0 text-[10px]">
                  {t(`kind.${row.kind}`)}
                </Badge>
                {row.burnAfterRead && (
                  <Badge variant="outline" className="shrink-0 text-[10px]">
                    {t("burnBadge")}
                  </Badge>
                )}
                {row.hasPassphrase && (
                  <Badge variant="outline" className="shrink-0 text-[10px]">
                    {t("passphraseBadge")}
                  </Badge>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {t("created")}: {new Date(row.createdAt).toLocaleString()} · {t("expires")}:{" "}
                {row.expiresAt ? new Date(row.expiresAt).toLocaleString() : t("expiryUnavailable")}
              </p>
              {row.files?.length || row.sessionId || row.sessionIds?.length ? (
                <p className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                  {row.files?.length ? (
                    <span className="inline-flex items-center gap-1">
                      <PaperclipIcon className="size-3" aria-hidden />
                      {t("files", {
                        count: row.files.length,
                        size: formatBytes(row.files.reduce((sum, file) => sum + file.size, 0)),
                      })}
                    </span>
                  ) : null}
                  {(() => {
                    if (!sourceTitles) return null
                    const ids = [
                      ...new Set([
                        ...(row.sessionId ? [row.sessionId] : []),
                        ...(row.sessionIds ?? []),
                      ]),
                    ]
                    if (ids.length === 0) return null
                    const liveTitles = ids
                      .filter((id) => sourceTitles.has(id))
                      .map((id) => sourceTitles.get(id) || t("untitledConversation"))
                    const label =
                      liveTitles.length > 0
                        ? t("fromConversation", { title: liveTitles.join(", ") })
                        : t("fromDeletedConversation")
                    return (
                      <span className="inline-flex min-w-0 items-center gap-1">
                        <MessageSquareIcon className="size-3 shrink-0" aria-hidden />
                        <span className="truncate">{label}</span>
                      </span>
                    )
                  })()}
                </p>
              ) : null}
            </div>
            {views[row.code] !== undefined ? (
              <span className="shrink-0 text-xs text-muted-foreground">
                {t("views", { count: views[row.code] })}
              </span>
            ) : (
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("viewsAction")}
                disabled={loadingStats === row.code}
                onClick={() => void onStats(row.code)}
              >
                <EyeIcon className="size-4" />
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon"
              aria-label={t("copy")}
              onClick={() => void onCopy(row.code)}
            >
              <CopyFeedbackIcon copied={copiedCode === row.code} size={16} />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t("open")}
              onClick={() => void onOpen(row.code)}
            >
              <ExternalLinkIcon className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t("renew")}
              disabled={renewing === row.code}
              onClick={() => void onRenew(row.code)}
            >
              <CalendarClockIcon className="size-4" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t("revoke")}
              disabled={revoking === row.code}
              onClick={() => void onRevoke(row.code)}
            >
              <Trash2Icon className="size-4" />
            </Button>
          </li>
        ))}
      </ul>

      {hasMore && (
        <Button variant="outline" size="sm" onClick={() => setLimit((prev) => prev + PAGE_SIZE)}>
          {t("showMore")}
        </Button>
      )}
    </section>
  )
}
