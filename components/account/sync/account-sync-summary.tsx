"use client"

/**
 * The account overview's line about account sync, from the build flag
 * (`lib/account-sync/feature-flag.ts`) and the table policies.
 *
 * - Flag off (the production default): the feature is dormant, and the page
 *   says so ("not in this build": nothing syncs) instead of omitting it.
 * - Flag on: how many kinds of data can sync, counted from `TABLE_POLICIES`;
 *   the sync section lists each of them (`SyncCapabilityDescription`).
 */

import { useTranslations } from "next-intl"

import { SYNCED_TABLES } from "@/lib/account-sync/data/tables"
import { accountSyncEnabled } from "@/lib/account-sync/feature-flag"

export function AccountSyncSummary() {
  const t = useTranslations("accountSync.summary")
  if (accountSyncEnabled()) {
    return (
      <p className="text-xs text-muted-foreground" data-testid="account-sync-capability-summary">
        {t("enabled", { count: SYNCED_TABLES.length })}
      </p>
    )
  }
  return (
    <p
      className="text-xs text-muted-foreground"
      data-testid="account-sync-not-in-build"
      title={t("notInBuildHint")}
    >
      {t("notInBuild")}
    </p>
  )
}
