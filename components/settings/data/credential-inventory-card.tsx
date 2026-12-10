"use client"

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import Link from "next/link"
import { KeyRoundIcon, RefreshCwIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { listCredentials } from "@/lib/browser/passwords"
import { loadCredentialInventory, type CredentialInventoryItem } from "@/lib/credentials/inventory"

/**
 * Unified read-only cross-credential overview (F8).
 *
 * Shows where credentials are held, which scope/target uses them, current
 * status (configured / expired / needs attention), and links to manage or
 * rotate each category — without ever reading or displaying secret values.
 */
export function CredentialInventoryCard() {
  const t = useTranslations("settings.data")
  const [items, setItems] = useState<CredentialInventoryItem[] | null>(null)
  const [loading, setLoading] = useState(true)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      setItems(await loadCredentialInventory({ listBrowserPasswords: listCredentials }))
    } catch {
      setItems([])
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    void loadCredentialInventory({ listBrowserPasswords: listCredentials })
      .then((next) => {
        if (!cancelled) setItems(next)
      })
      .catch(() => {
        if (!cancelled) setItems([])
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const formatHolder = (holder: string) => {
    if (holder.startsWith("host:")) {
      return t("credentialInventory.holders.host", { label: holder.slice("host:".length) })
    }
    if (
      holder === "local-secret-store" ||
      holder === "local-keyring" ||
      holder === "host-project-secrets" ||
      holder === "device-password-vault"
    ) {
      return t(`credentialInventory.holders.${holder}`)
    }
    return holder
  }

  const formatScope = (scope: string) => {
    if (
      scope === "active-account" ||
      scope === "mcp-servers" ||
      scope === "webrtc-companion" ||
      scope === "remote-host" ||
      scope === "project-workspaces" ||
      scope === "device-shared"
    ) {
      return t(`credentialInventory.scopes.${scope}`)
    }
    return scope
  }

  const formatLabel = (label: string) => {
    if (label === "browser-vault") return t("credentialInventory.labels.browserVault")
    return label
      .split(", ")
      .map((part) => {
        if (part === "legacy-default") return t("credentialInventory.labels.legacyDefault")
        const staticMatch = /^static:(\d+)$/.exec(part)
        if (staticMatch) {
          return t("credentialInventory.labels.staticTurn", { count: Number(staticMatch[1]) })
        }
        return part
      })
      .join(", ")
  }

  const formatTimestamp = (ms: number | null | undefined) => {
    if (typeof ms !== "number" || !Number.isFinite(ms)) return null
    return new Date(ms).toLocaleString()
  }

  return (
    <Card className="space-y-3 p-4" data-testid="credential-inventory-card">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <KeyRoundIcon className="size-4" />
          <Label className="text-sm">{t("credentialInventory.title")}</Label>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="size-6"
          onClick={() => void refresh()}
          disabled={loading}
          aria-label={t("credentialInventory.refresh")}
        >
          {loading ? <Spinner className="size-3" /> : <RefreshCwIcon className="size-3" />}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("credentialInventory.description")}</p>

      {items && items.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t("credentialInventory.empty")}</p>
      ) : (
        <ul className="divide-y rounded-md border">
          {(items ?? []).map((item) => (
            <li
              key={item.id}
              data-testid={`credential-inventory-item-${item.category}`}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">
                    {t(`credentialInventory.categories.${item.category}`)}
                  </span>
                  <Badge
                    variant={item.status === "expired" ? "destructive" : "secondary"}
                    className="text-[10px]"
                  >
                    {t(`credentialInventory.status.${item.status}`)}
                  </Badge>
                  <span className="text-muted-foreground">
                    {t("credentialInventory.count", { count: item.count })}
                  </span>
                </div>
                <p className="truncate text-[11px] text-muted-foreground">
                  {t("credentialInventory.meta", {
                    holder: formatHolder(item.holder),
                    scope: formatScope(item.targetScope),
                    label: formatLabel(item.label),
                  })}
                </p>
                {(formatTimestamp(item.expiresAt) || formatTimestamp(item.updatedAt)) && (
                  <p
                    className="truncate text-[11px] text-muted-foreground"
                    data-testid={`credential-inventory-time-${item.category}`}
                  >
                    {[
                      formatTimestamp(item.expiresAt)
                        ? t(
                            item.status === "expired"
                              ? "credentialInventory.expiredAt"
                              : "credentialInventory.expiresAt",
                            { time: formatTimestamp(item.expiresAt)! }
                          )
                        : null,
                      formatTimestamp(item.updatedAt)
                        ? t("credentialInventory.updatedAt", {
                            time: formatTimestamp(item.updatedAt)!,
                          })
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </p>
                )}
              </div>
              <Button variant="outline" size="sm" asChild className="h-7 text-[11px]">
                <Link href={item.manageHref}>{t("credentialInventory.manage")}</Link>
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  )
}
