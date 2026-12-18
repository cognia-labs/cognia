"use client"

/**
 * What account sync carries (ADR-0215 §7), as the account page states it:
 * every synced table from `TABLE_POLICIES` with its class, the fields that
 * sync, the fields that stay on each device and the rows every device keeps
 * for itself. Derived from the policy data (`describeSyncedTables`), never
 * written by hand, so the page cannot promise more or less than the engine
 * syncs. Field names are shown as the identifiers the policy uses.
 *
 * Rendered only where the build has account sync; with the flag off the
 * account page says "not in this build" instead (`AccountSyncSummary`).
 */

import { useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import {
  describeSyncedTables,
  type RowExclusion,
  type SyncedTableDescription,
} from "@/lib/account-sync/data/tables"

const EXCLUSION_KEY: Record<RowExclusion, "builtIn"> = { "built-in": "builtIn" }

function FieldList({ label, fields, testId }: { label: string; fields: string[]; testId: string }) {
  const t = useTranslations("accountSync.capability")
  return (
    <div className="flex flex-col gap-1" data-testid={testId}>
      <span className="text-[11px] font-medium text-muted-foreground">{label}</span>
      {fields.length > 0 ? (
        <ul className="flex flex-wrap gap-1">
          {fields.map((field) => (
            <li key={field}>
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-[10px]">{field}</code>
            </li>
          ))}
        </ul>
      ) : (
        <span className="text-[11px] text-muted-foreground">{t("none")}</span>
      )}
    </div>
  )
}

function TableEntry({ description }: { description: SyncedTableDescription }) {
  const t = useTranslations("accountSync.capability")
  const { table, cls, synced, local, excludes } = description
  return (
    <li
      className="flex flex-col gap-1 rounded-md border p-2"
      data-testid={`account-sync-capability-${table}`}
      data-class={cls}
      data-synced={synced.length}
      data-local={local.length}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium">{t(`tables.${table}`)}</span>
        <Badge variant="outline" className="text-[10px]">
          {t(`class.${cls}`)}
        </Badge>
      </div>
      <span className="text-[11px] text-muted-foreground">
        {t(cls === "settings" ? "settingsCounts" : "counts", {
          synced: synced.length,
          local: local.length,
        })}
      </span>
      {excludes ? (
        <span
          className="text-[11px] text-muted-foreground"
          data-testid={`account-sync-capability-${table}-excludes`}
        >
          {t(`excludes.${EXCLUSION_KEY[excludes]}`)}
        </span>
      ) : null}
      <details className="text-xs">
        <summary className="cursor-pointer text-[11px] text-muted-foreground">
          {t("fields")}
        </summary>
        <div className="flex flex-col gap-2 pt-1">
          <FieldList
            label={t("syncedFields")}
            fields={synced}
            testId={`account-sync-capability-${table}-synced`}
          />
          <FieldList
            label={t("localFields")}
            fields={local}
            testId={`account-sync-capability-${table}-local`}
          />
        </div>
      </details>
    </li>
  )
}

export function SyncCapabilityDescription() {
  const t = useTranslations("accountSync.capability")
  const tables = describeSyncedTables()
  return (
    <details className="flex flex-col gap-2 text-xs" data-testid="account-sync-capability">
      <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground">
        {t("title", { count: tables.length })}
      </summary>
      <p className="pt-1 text-[11px] text-muted-foreground">{t("intro")}</p>
      <ul className="flex flex-col gap-2 pt-1">
        {tables.map((description) => (
          <TableEntry key={description.table} description={description} />
        ))}
      </ul>
    </details>
  )
}

/** The labels of the synced tables of one class, in policy order (for the class switches). */
export function useSyncedTableLabels(): (cls: SyncedTableDescription["cls"]) => string {
  const t = useTranslations("accountSync.capability")
  return (cls) =>
    describeSyncedTables()
      .filter((description) => description.cls === cls)
      .map((description) => t(`tables.${description.table}`))
      .join(t("listSeparator"))
}
