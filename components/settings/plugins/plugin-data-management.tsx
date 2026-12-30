"use client"

import { useEffect, useMemo, useReducer, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { DatabaseIcon, Loader2Icon, Trash2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { getDb } from "@/lib/db/schema"
import { subscribeAccountScopeChanged } from "@/lib/accounts/active-account-id"
import { usePluginStorageEstimate } from "@/hooks/plugins/use-plugin-storage-estimate"
import { formatBytesCompact } from "@/lib/observability/format-utils"
import { inspectPluginBrowserData, type PluginBrowserData } from "@/lib/plugin/api/storage-api"
import {
  capturePluginDataScope,
  pluginCanWriteBack,
  PluginDataResetError,
  resetPluginData,
  type PluginDataTarget,
} from "@/lib/plugin/lifecycle/plugin-data-reset"
import { fromNamespacedTableName } from "@/lib/plugin/dexie/namespace"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"

interface Props {
  pluginId?: string
}

/** The table's own name; the `<pluginId>:` prefix repeats the row's plugin. */
function logicalTableName(name: string): string {
  return fromNamespacedTableName(name)?.tableName ?? name
}

export function PluginDataManagement({ pluginId }: Props = {}) {
  const [scope, refresh] = useReducer(capturePluginDataScope, undefined, capturePluginDataScope)
  useEffect(() => {
    const unsubscribe = subscribeAccountScopeChanged(refresh)
    window.addEventListener("storage", refresh)
    window.addEventListener("focus", refresh)
    return () => {
      unsubscribe()
      window.removeEventListener("storage", refresh)
      window.removeEventListener("focus", refresh)
    }
  }, [])
  // Dexie's live query retains its previous result until a new subscription emits.
  return (
    <AccountPluginData
      key={`${scope.identity}:${pluginId ?? ""}`}
      scope={scope}
      refresh={refresh}
      pluginId={pluginId}
    />
  )
}

function AccountPluginData({
  pluginId,
  scope,
  refresh,
}: Props & {
  scope: ReturnType<typeof capturePluginDataScope>
  refresh: () => void
}) {
  const t = useTranslations("settings.plugins.dataManagement")
  const td = useTranslations("plugins.detailData.dataManagement")
  const [pending, setPending] = useState<string | null>(null)
  const mirrored = isMirroredPluginClient()
  const browser = useMemo(() => {
    if (mirrored || !scope.isCurrent()) return []
    try {
      return inspectPluginBrowserData(pluginId)
    } catch {
      return null
    }
  }, [mirrored, scope, pluginId])

  const registrations = useLiveQuery(async () => {
    const db = getDb()
    const table = db.pluginDexieMeta
    const [metas, syncs] = await Promise.all([
      pluginId ? table.where("pluginId").equals(pluginId).toArray() : table.toArray(),
      pluginId
        ? db.externalSyncCursors.where("owner").equals(`plugin:${pluginId}`).toArray()
        : db.externalSyncCursors.where("owner").startsWith("plugin:").toArray(),
    ])
    const rows = new Map<string, { pluginId: string; tableNames: string[]; syncCount: number }>(
      metas.map((meta) => [
        meta.pluginId,
        { pluginId: meta.pluginId, tableNames: meta.tableNames, syncCount: 0 },
      ])
    )
    for (const sync of syncs) {
      const id = sync.owner.slice("plugin:".length)
      const row = rows.get(id) ?? { pluginId: id, tableNames: [], syncCount: 0 }
      row.syncCount++
      rows.set(id, row)
    }
    return [...rows.values()]
  }, [pluginId])

  if (registrations === undefined) {
    // Still reading: an empty-state sentence here would flash a false "none".
    return (
      <div aria-busy="true" data-testid="plugin-data-management-loading">
        <Skeleton className="h-4 w-40" />
      </div>
    )
  }

  if (!mirrored && !scope.isCurrent()) return <p role="alert">{t("scopeChanged")}</p>

  const rows = new Map<
    string,
    { registered?: (typeof registrations)[number]; local?: PluginBrowserData }
  >()
  for (const registered of registrations) rows.set(registered.pluginId, { registered })
  for (const local of browser ?? [])
    rows.set(local.pluginId, { ...rows.get(local.pluginId), local })
  if (!mirrored && rows.size === 0 && browser !== null) {
    return (
      <p className="@container flex items-center gap-2 text-xs text-muted-foreground">
        <DatabaseIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <span>{pluginId ? t("emptyForPlugin") : t("emptyForAll")}</span>
      </p>
    )
  }

  const handlePurge = async (id: string, target: PluginDataTarget) => {
    setPending(id)
    try {
      await resetPluginData(scope, id, target)
      const message =
        target.kind === "registered"
          ? "purged"
          : target.kind === "entry"
            ? "entryRemoved"
            : "preferencesReset"
      toast.success(t(message, { pluginId: id }))
    } catch (error) {
      if (error instanceof PluginDataResetError) {
        toast.error(error.code === "mirroredBlocked" ? td(error.code) : t(error.code))
      } else {
        toast.error(td("purgeFailed", { pluginId: id }), {
          description: error instanceof Error ? error.message : String(error),
        })
      }
    } finally {
      setPending(null)
      refresh()
    }
  }

  return (
    <div
      className="@container space-y-2 text-xs"
      data-testid={pluginId ? "plugin-data-management-single" : "plugin-data-management-list"}
    >
      {mirrored ? (
        <p
          className="border-l-2 border-amber-500 pl-2 text-muted-foreground"
          data-testid="plugin-data-management-blocked"
        >
          {td("mirroredBlocked")}
        </p>
      ) : (
        <p className="break-all text-muted-foreground">
          {t("account", { account: scope.accountId })}
        </p>
      )}
      {browser === null && <p role="alert">{t("unavailable")}</p>}
      <ul className="divide-y">
        {Array.from(rows, ([id, { registered, local }]) => {
          const running = local && pluginCanWriteBack(id)
          const action = (target: PluginDataTarget) => (
            <ResetButton
              key={target.kind === "entry" ? target.key : target.kind}
              target={target}
              id={id}
              account={scope.accountId}
              busy={pending === id}
              disabled={mirrored || pending !== null || (!!running && target.kind !== "registered")}
              onConfirm={() => void handlePurge(id, target)}
            />
          )
          return (
            <li key={id} className="space-y-3 py-3 first:pt-0 last:pb-0">
              {!pluginId && <p className="font-medium break-all">{id}</p>}
              {registered && (
                <div className={ROW_CLASS}>
                  <div className="min-w-0 flex-1 space-y-1 text-muted-foreground">
                    <p className="flex flex-wrap gap-x-2">
                      <span>{td("tableCount", { count: registered.tableNames.length })}</span>
                      {registered.syncCount > 0 && (
                        <span>{t("syncCount", { count: registered.syncCount })}</span>
                      )}
                      {!mirrored && registered.tableNames.length > 0 && <RegisteredUsage id={id} />}
                    </p>
                    <ul className="flex flex-wrap gap-x-3 gap-y-0.5">
                      {registered.tableNames.map((name) => (
                        <li key={name} className="font-mono text-[11px] break-all" title={name}>
                          {logicalTableName(name)}
                        </li>
                      ))}
                    </ul>
                  </div>
                  {action({ kind: "registered" })}
                </div>
              )}
              {local && local.entries.length > 0 && <SavedEntries data={local} action={action} />}
              {local && local.settingsBytes > 0 && (
                <div className={ROW_CLASS}>
                  <p>{t("preferences", { size: formatBytesCompact(local.settingsBytes) })}</p>
                  {action({ kind: "preferences" })}
                </div>
              )}
              {running && <p className="text-muted-foreground">{t("disableFirst")}</p>}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

const ROW_CLASS = "flex flex-col gap-2 @sm:flex-row @sm:items-center @sm:justify-between"

function RegisteredUsage({ id }: { id: string }) {
  const t = useTranslations("settings.plugins.dataManagement")
  const { estimate } = usePluginStorageEstimate(id)
  if (!estimate) return null
  const bytes = estimate.tables
    .filter(
      (row) =>
        row.kind === "plugin" ||
        row.table === "pluginDataSnapshots" ||
        row.table === "pluginDataSnapshotRows"
    )
    .reduce((total, row) => total + row.estimatedBytes, 0)
  return (
    <span>
      {t(estimate.unavailableTables.length ? "registeredPartial" : "registeredSize", {
        size: formatBytesCompact(bytes),
      })}
    </span>
  )
}

function SavedEntries({
  data,
  action,
}: {
  data: PluginBrowserData
  action: (target: PluginDataTarget) => React.ReactNode
}) {
  const t = useTranslations("settings.plugins.dataManagement")
  const [selection, setSelection] = useState<string>()
  const entry = data.entries.find((item) => item.key === selection) ?? data.entries[0]!
  const label = (item: typeof entry) =>
    t(item.encrypted ? "encryptedEntry" : "entry", {
      key: item.key || t("unnamed"),
      size: formatBytesCompact(item.bytes),
    })
  return (
    <div className={ROW_CLASS}>
      <div className="min-w-0 flex-1 space-y-1">
        <p>
          {t("savedEntries", { count: data.entries.length, size: formatBytesCompact(data.bytes) })}
        </p>
        {data.entries.length === 1 ? (
          <p className="font-mono text-muted-foreground break-all">{label(entry)}</p>
        ) : (
          <NativeSelect
            size="sm"
            native
            aria-label={t("selectEntry")}
            wrapperClassName="max-w-full"
            value={entry.key}
            onChange={(event) => setSelection(event.currentTarget.value)}
          >
            {data.entries.map((item) => (
              <option key={item.key} value={item.key}>
                {label(item)}
              </option>
            ))}
          </NativeSelect>
        )}
      </div>
      {action({ kind: "entry", key: entry.key })}
    </div>
  )
}

function ResetButton({
  id,
  account,
  target,
  disabled,
  busy,
  onConfirm,
}: {
  id: string
  account: string
  target: PluginDataTarget
  disabled: boolean
  busy: boolean
  onConfirm: () => void
}) {
  const t = useTranslations("settings.plugins.dataManagement")
  const td = useTranslations("plugins.detailData.dataManagement")
  const button =
    target.kind === "registered"
      ? "deleteButton"
      : target.kind === "entry"
        ? "deleteEntry"
        : "resetPreferences"
  const context = { pluginId: id, account }
  const description =
    target.kind === "entry"
      ? t("deleteDialog.entry", { ...context, key: target.key || t("unnamed") })
      : t(
          target.kind === "registered" ? "deleteDialog.description" : "deleteDialog.preferences",
          context
        )
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className="shrink-0 self-start text-destructive hover:text-destructive pointer-coarse:h-10"
          disabled={disabled}
          data-testid={target.kind === "registered" ? `delete-data-${id}` : undefined}
        >
          {busy ? (
            <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Trash2Icon className="size-3.5" aria-hidden="true" />
          )}
          {busy ? td("deleting") : t(button)}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("deleteDialog.title")}</AlertDialogTitle>
          <AlertDialogDescription className="break-words">{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("deleteDialog.cancel")}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>
            {t("deleteDialog.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
