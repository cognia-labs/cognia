"use client"

// Lists the share links the owner created (local Dexie mirror) with copy /
// open / revoke. Revoking calls the worker DELETE and flips the local row.

import { useEffect, useRef, useState } from "react"
import { useLocale, useNow, useTranslations } from "next-intl"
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
import {
  getSharedLinkByCode,
  listSharedLinkSummaries,
  canOpenSharedLink,
  type SharedLinkSummary,
} from "@/lib/db/shared-links"
import { formatBytes } from "@/lib/perf/backend/format"
import { revokeShareLink, getShareStats, ShareOwnerSyncError } from "@/lib/share/client"
import { retryPendingShareRevocations } from "@/lib/share/session-links"
import { ShareDeploymentError } from "@/lib/share/capabilities"
import type { ShareStats } from "@/lib/share/types"
import {
  extendShareLink,
  loadShareRenewalOptions,
  type ShareRenewalOption,
} from "@/lib/share/renew"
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
  const locale = useLocale()
  const t = useTranslations("share.myShares")
  const tShare = useTranslations("share")
  const now = useNow({ updateInterval: 15_000 }).getTime()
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
  const pending = useLiveQuery(
    async () =>
      (await listSharedLinkSummaries({ limit: 1, where: (row) => row.revokePending === true }))
        .length > 0,
    []
  )
  const [retrying, setRetrying] = useState(false)
  const [options, setOptions] = useState<{ id: string; choices: ShareRenewalOption[] }>()
  const [revoking, setRevoking] = useState<string | null>(null)
  const [renewing, setRenewing] = useState<string | null>(null)
  // Lazily fetched per-link view counts (avoid N network calls on mount).
  const [checks, setChecks] = useState<
    Record<string, { stats?: ShareStats | null; failed: boolean; revoked?: boolean }>
  >({})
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
  const readFullUrl = async (row: SharedLinkSummary): Promise<string | null> => {
    try {
      const link = await getSharedLinkByCode(row.code)
      if (link?.id === row.id && canOpenSharedLink(link, Date.now()) && link.url.includes("#"))
        return link.url
    } catch (err) {
      log.error("link-key-read-failed", { error: err instanceof Error ? err.message : String(err) })
    }
    toast.error(t("linkUnavailable"))
    return null
  }

  const onOpen = async (row: SharedLinkSummary) => {
    const url = await readFullUrl(row)
    if (!url) return
    try {
      await openExternal(url)
    } catch (err) {
      log.error("open-failed", { error: err instanceof Error ? err.message : String(err) })
      toast.error(t("openFailed"))
    }
  }

  const onCopy = async (row: SharedLinkSummary) => {
    const url = await readFullUrl(row)
    if (!url) return
    const ok = await copyTextToClipboard(url, { scope: "share", logger: log })
    if (!ok) return
    setCopiedCode(row.id)
    if (copyResetRef.current) clearTimeout(copyResetRef.current)
    copyResetRef.current = setTimeout(() => setCopiedCode(null), 1500)
    toast.success(t("copy"))
  }

  const onStats = async ({ code, id }: SharedLinkSummary) => {
    setLoadingStats(id)
    try {
      const stats = await getShareStats(code, undefined, undefined, id)
      setChecks((prev) => ({ ...prev, [id]: { stats, failed: false, revoked: prev[id]?.revoked } }))
    } catch {
      setChecks((prev) => ({ ...prev, [id]: { ...prev[id], failed: true } }))
      toast.error(t("statsError"))
    } finally {
      setLoadingStats(null)
    }
  }

  const onRenew = async ({ code, id }: SharedLinkSummary, choice?: ShareRenewalOption) => {
    if (!choice && options?.id === id) {
      setOptions(undefined)
      return
    }
    setRenewing(id)
    try {
      if (!choice) {
        setOptions({ id, choices: await loadShareRenewalOptions(code, id) })
        return
      }
      const expiresAt = await extendShareLink(code, choice, undefined, undefined, id)
      if (expiresAt === undefined) setOptions({ id, choices: [] })
      else {
        setOptions(undefined)
        toast.success(t("renewed", { date: new Date(expiresAt).toLocaleString(locale) }))
      }
    } catch (err) {
      setOptions(undefined)
      if (err instanceof ShareOwnerSyncError && err.expiresAt) {
        toast.error(t("renewedSync", { date: new Date(err.expiresAt).toLocaleString(locale) }))
      } else if (err instanceof ShareDeploymentError)
        toast.error(tShare(`deployment.${err.reason}`))
      else
        toast.error(
          err instanceof FileShareRefusedError ? tShare(REFUSAL_KEY[err.reason]) : t("renewError")
        )
    } finally {
      setRenewing(null)
    }
  }

  const onRevoke = async ({ code, id }: SharedLinkSummary) => {
    setRevoking(id)
    try {
      await revokeShareLink(code, undefined, undefined, { rowId: id })
      toast.success(t("revokedToast"))
    } catch (err) {
      if (err instanceof ShareOwnerSyncError) {
        setChecks((prev) => ({ ...prev, [id]: { ...prev[id], failed: false, revoked: true } }))
        toast.error(t("revokedSync"))
      } else toast.error(t("revokeFailed"))
    } finally {
      setRevoking(null)
    }
  }

  const onRetry = async () => {
    setRetrying(true)
    try {
      const { failed, revoked } = await retryPendingShareRevocations()
      if (failed > 0) toast.error(tShare("deleteLinks.failed", { count: failed }))
      else if (revoked > 0) toast.success(tShare("deleteLinks.revoked", { count: revoked }))
    } catch {
      toast.error(tShare("deleteLinks.failedAll"))
    } finally {
      setRetrying(false)
    }
  }

  return (
    <section className="space-y-3">
      <div>
        <h3 className="text-sm font-medium">{t("title")}</h3>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
      </div>

      {pending && (
        <Button
          variant="outline"
          size="sm"
          disabled={retrying || !!revoking}
          onClick={() => void onRetry()}
        >
          {t("retryPending")}
        </Button>
      )}
      {rows && rows.length === 0 && <p className="text-sm text-muted-foreground">{t("empty")}</p>}

      <ul className="space-y-2">
        {rows?.map((row) => {
          const check = checks[row.id]
          const stats = check?.stats
          const views = Math.max(row.viewCount ?? -1, stats?.viewCount ?? -1)
          const exhausted =
            row.remoteState === "exhausted" ||
            stats?.state === "exhausted" ||
            (row.maxViews !== undefined && views >= row.maxViews)
          const unavailable =
            row.remoteState === "unavailable" || stats === null || !!stats?.revoked
          const expired = row.expiresAt !== undefined && row.expiresAt <= now
          const usable =
            canOpenSharedLink(row, now) && !unavailable && !exhausted && !check?.revoked
          const mayRenew =
            !!row.expiresAt &&
            (usable ||
              (!!row.renewal &&
                !row.revokePending &&
                !check?.revoked &&
                !unavailable &&
                !exhausted))
          const state = check?.revoked
            ? "revokedSync"
            : row.revokePending
              ? "revokePending"
              : (row.publication ??
                (unavailable
                  ? "unavailable"
                  : exhausted
                    ? "exhausted"
                    : row.renewal
                      ? "renewPending"
                      : expired
                        ? "expired"
                        : views < 0
                          ? "unknown"
                          : "active"))
          return (
            <li key={row.id} className="flex flex-wrap items-center gap-2 rounded-md border p-3">
              <div className="min-w-0 flex-1 basis-56 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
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
                  {t("created")}: {new Date(row.createdAt).toLocaleString(locale)} · {t("expires")}:{" "}
                  {row.expiresAt
                    ? new Date(row.expiresAt).toLocaleString(locale)
                    : t("expiryUnavailable")}
                </p>
                <p className="break-all text-xs text-muted-foreground">
                  {row.orgId
                    ? tShare("organization.scope", { orgId: row.orgId })
                    : tShare("organization.personal")}
                  {row.maxViews !== undefined && <> · {t("maxViews", { count: row.maxViews })}</>}
                </p>
                <p className="text-xs font-medium">{t(state)}</p>
                {check?.failed && (
                  <p role="alert" className="text-xs text-destructive">
                    {t("statsError")}
                  </p>
                )}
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
              <div className="flex flex-wrap items-center gap-1">
                {views >= 0 && (
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {t("views", { count: views })}
                  </span>
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t("viewsAction")}
                  disabled={!!loadingStats || retrying || revoking === row.id}
                  onClick={() => void onStats(row)}
                >
                  <EyeIcon className="size-4" />
                </Button>
                {usable && (
                  <>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t("copy")}
                      onClick={() => void onCopy(row)}
                    >
                      <CopyFeedbackIcon copied={copiedCode === row.id} size={16} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={t("open")}
                      onClick={() => void onOpen(row)}
                    >
                      <ExternalLinkIcon className="size-4" />
                    </Button>
                  </>
                )}
                {mayRenew && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={t("renew")}
                    aria-expanded={options?.id === row.id}
                    disabled={!!renewing || revoking === row.id}
                    onClick={() => void onRenew(row)}
                  >
                    <CalendarClockIcon className="size-4" />
                  </Button>
                )}
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t("revoke")}
                  disabled={!!revoking || retrying || renewing === row.id}
                  onClick={() => void onRevoke(row)}
                >
                  <Trash2Icon className="size-4" />
                </Button>
              </div>
              {mayRenew && options?.id === row.id && (
                <div className="flex w-full flex-wrap gap-2 border-t pt-2">
                  {options.choices.length === 0 ? (
                    <span role="status" className="text-xs text-muted-foreground">
                      {t("noExtension")}
                    </span>
                  ) : (
                    options.choices.map((choice) => (
                      <Button
                        key={choice.ttlSeconds}
                        size="sm"
                        variant="outline"
                        disabled={!!renewing || revoking === row.id}
                        onClick={() => void onRenew(row, choice)}
                      >
                        {t("renewChoice", {
                          date: new Date(choice.expiresAt).toLocaleString(locale),
                        })}
                      </Button>
                    ))
                  )}
                </div>
              )}
            </li>
          )
        })}
      </ul>

      {hasMore && (
        <Button variant="outline" size="sm" onClick={() => setLimit((prev) => prev + PAGE_SIZE)}>
          {t("showMore")}
        </Button>
      )}
    </section>
  )
}
