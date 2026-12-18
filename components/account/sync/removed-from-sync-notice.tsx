"use client"

/**
 * This device was removed by another one (protocol §5.5, ADR-0215 §10):
 * when, by which device, and what this device did about it
 * (`RemovalDisposition`). Sync stopped in every case; the profile was locked
 * when it was the open one, and its remembered unlock withdrawn. The
 * device-managed workspace has no password, so it says only sync stopped.
 * The local content stays: deleting it is the separate "delete profile"
 * action with its own confirmation, never offered here.
 */

import { useTranslations } from "next-intl"

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import type { RemovalRecord } from "@/lib/account-sync/vault-store"

export function RemovedFromSyncNotice({
  removal,
  onRejoin,
}: {
  removal: RemovalRecord
  onRejoin: () => void
}) {
  const t = useTranslations("accountSync.removed")
  const date = new Date(removal.at).toLocaleString()
  const disposition = removal.disposition
  const deviceManaged = disposition?.profile === "device-managed"

  const profileLine =
    disposition?.profile === "locked"
      ? t("locked")
      : disposition?.profile === "not-open"
        ? t("notOpen")
        : deviceManaged
          ? t("deviceManaged")
          : null
  const rememberLine =
    disposition?.rememberedUnlock === "withdrawn"
      ? t("rememberWithdrawn")
      : disposition?.rememberedUnlock === "failed"
        ? t("rememberFailed")
        : null

  return (
    <Alert
      data-testid="account-sync-removed"
      data-profile={disposition?.profile ?? "pending"}
      data-remembered-unlock={disposition?.rememberedUnlock ?? "pending"}
    >
      <AlertTitle>{t("title")}</AlertTitle>
      <AlertDescription className="flex flex-col gap-2">
        <span data-testid="account-sync-removed-by">
          {removal.byName
            ? t("by", { date, name: removal.byName })
            : t("byAnotherDevice", { date })}
        </span>
        <span data-testid="account-sync-removed-sync">{t("syncStopped")}</span>
        {profileLine ? <span data-testid="account-sync-removed-profile">{profileLine}</span> : null}
        {rememberLine ? (
          <span
            data-testid="account-sync-removed-remember"
            className={
              disposition?.rememberedUnlock === "failed"
                ? "font-medium text-destructive"
                : undefined
            }
          >
            {rememberLine}
          </span>
        ) : null}
        <span data-testid="account-sync-removed-local">
          {disposition && !deviceManaged ? t("localKeptPassword") : t("localKept")}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start"
          onClick={onRejoin}
          data-testid="account-sync-rejoin"
        >
          {t("rejoin")}
        </Button>
      </AlertDescription>
    </Alert>
  )
}
