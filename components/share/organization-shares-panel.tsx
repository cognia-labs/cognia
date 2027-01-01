"use client"

import { useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useLocale, useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { ShareOwnerSyncError } from "@/lib/share/client"
import {
  listOrganizationShares,
  resolveOrganizationShareEndpoint,
  revokeOrganizationShare,
  type OrganizationShareEndpoint,
  type OrganizationSharePage,
} from "@/lib/share/organization"

export function OrganizationSharesPanel({ enabled }: { enabled?: boolean }) {
  const t = useTranslations("share.organization")
  const endpoint = useLiveQuery(() => resolveOrganizationShareEndpoint().catch(() => null), [])
  if (endpoint === undefined || enabled === false) return null
  if (!endpoint)
    return enabled ? <p className="text-xs text-muted-foreground">{t("unavailable")}</p> : null
  return (
    <OrganizationShares
      key={JSON.stringify([endpoint.baseUrl, endpoint.organization.orgId])}
      endpoint={endpoint}
    />
  )
}

function OrganizationShares({ endpoint }: { endpoint: OrganizationShareEndpoint }) {
  const t = useTranslations("share.organization")
  const locale = useLocale()
  const owner = useTranslations("share.myShares")
  const [busy, setBusy] = useState(false)
  const [page, setPage] = useState<OrganizationSharePage>()
  const [error, setError] = useState<string>()
  const [confirm, setConfirm] = useState<string>()
  const [laterPage, setLaterPage] = useState(false)
  const [partial, setPartial] = useState(false)

  async function load(cursor?: string) {
    setBusy(true)
    setError(undefined)
    setConfirm(undefined)
    try {
      const next = await listOrganizationShares(endpoint, cursor)
      setPage(next)
      setLaterPage(!!cursor)
      setPartial(Boolean(next.partial || next.failedCodes?.length || (cursor && partial)))
    } catch {
      setError(t("failed"))
    } finally {
      setBusy(false)
    }
  }

  async function revoke(code: string) {
    setBusy(true)
    setError(undefined)
    try {
      await revokeOrganizationShare(endpoint, code)
    } catch (err) {
      if (!(err instanceof ShareOwnerSyncError)) {
        setError(owner("revokeFailed"))
        return
      }
      setError(owner("revokedSync"))
    } finally {
      setConfirm(undefined)
      setBusy(false)
    }
    setPage(
      (current) =>
        current && { ...current, shares: current.shares.filter((row) => row.code !== code) }
    )
  }

  return (
    <section className="space-y-3 border-t pt-4" aria-label={t("label")} aria-busy={busy}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="break-all text-sm font-medium">
          {t("scope", { orgId: endpoint.organization.orgId })}
        </h4>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void load()}>
          {t(page ? "refresh" : "load")}
        </Button>
      </div>
      {partial && (
        <p className="text-xs text-muted-foreground" role="status">
          {t("partial")}
        </p>
      )}
      {error && (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
      {page && !partial && !page.shares.length && !page.nextCursor && (
        <p className="text-xs text-muted-foreground">{t(laterPage ? "emptyPage" : "empty")}</p>
      )}
      {page?.shares.map((row) => (
        <div key={row.code} className="flex flex-wrap items-center gap-2 text-xs">
          <div className="min-w-0 flex-1 space-y-1 break-all">
            <code>{row.code}</code>
            <span className="ms-2 text-muted-foreground">
              {t("views", { count: row.viewCount })}
            </span>
            <p>{row.creatorUserId ? t("by", { creator: row.creatorUserId }) : t("unknown")}</p>
            {row.expiresAt !== undefined && (
              <p>
                {owner("expires")} {new Date(row.expiresAt).toLocaleString(locale)}
              </p>
            )}
          </div>
          {confirm === row.code ? (
            <div className="space-y-1">
              <p>{t("confirm", { code: row.code })}</p>
              <div className="flex flex-wrap gap-1">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setConfirm(undefined)}
                >
                  {t("cancel")}
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => void revoke(row.code)}
                >
                  {t("revoke")}
                </Button>
              </div>
            </div>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              aria-label={t("action", { code: row.code })}
              onClick={() => setConfirm(row.code)}
            >
              {owner("revoke")}
            </Button>
          )}
        </div>
      ))}
      {page?.nextCursor && (
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => void load(page.nextCursor)}
        >
          {t("more")}
        </Button>
      )}
    </section>
  )
}
