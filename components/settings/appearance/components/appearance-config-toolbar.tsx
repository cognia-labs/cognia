"use client"

// Export / import the whole appearance config as a shareable JSON file. Sits in
// the Appearance section header next to the shell's section-reset button.
// Export lets the user pick which categories to include (excluding sunset
// coordinates by default for privacy) and downloads via the shared
// `downloadFile`. Import strictly validates every key with field-path error
// reporting, previews field-level changes in a confirm dialog, and offers a
// one-click Undo toast action to restore the previous values.

import { useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { AlertTriangleIcon, DownloadIcon, UploadIcon } from "lucide-react"
import { Surface } from "@/components/surface/surface"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { usePlatform } from "@/hooks/use-platform"
import { downloadFile } from "@/lib/files/download"
import { useSettingsStore } from "@/stores/settings"
import type { AppSettings } from "@cognia/agent-config-types"
import {
  APPEARANCE_EXPORT_SCOPES,
  countConfigKeys,
  diffAppearancePatch,
  exportAppearanceConfig,
  importAppearanceConfig,
  type AppearanceConfigKey,
  type AppearanceConfigPatch,
  type AppearanceExportScope,
} from "@/lib/appearance/appearance-config-io"

/**
 * `accept` for the import picker. The Capacitor Android WebView turns `accept`
 * into the picker intent's MIME filter, and a document-only filter such as
 * `application/json` left no picker that would open on some OEM builds, so the
 * import button did nothing. The file is validated after reading anyway, so
 * the phone drops the filter.
 */
const IMPORT_ACCEPT = "application/json,.json"

/** yyyymmdd-hhmm — a human-sortable filename stamp, computed at click time. */
function stamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

function capturePreviousValues(
  current: Partial<AppSettings> | null | undefined,
  patch: AppearanceConfigPatch
): Partial<AppSettings> {
  const prev: Record<string, unknown> = {}
  const base = current ?? {}
  for (const key of Object.keys(patch) as AppearanceConfigKey[]) {
    prev[key] = base[key]
  }
  return prev as Partial<AppSettings>
}

export function AppearanceConfigToolbar() {
  const t = useTranslations("settings.appearance.io")
  const settings = useSettingsStore((s) => s.settings)
  const save = useSettingsStore((s) => s.save)
  const nativeMobile = usePlatform() === "mobile"
  const [pending, setPending] = useState<AppearanceConfigPatch | null>(null)
  const [exportOpen, setExportOpen] = useState(false)
  const [selectedScopes, setSelectedScopes] = useState<Set<AppearanceExportScope>>(
    () => new Set(APPEARANCE_EXPORT_SCOPES)
  )
  const [includeLocation, setIncludeLocation] = useState(false)

  const toggleScope = (scope: AppearanceExportScope, checked: boolean) => {
    setSelectedScopes((prev) => {
      const next = new Set(prev)
      if (checked) next.add(scope)
      else next.delete(scope)
      return next
    })
  }

  const handleExport = async () => {
    const scopes = APPEARANCE_EXPORT_SCOPES.filter((s) => selectedScopes.has(s))
    if (scopes.length === 0) {
      toast.error(t("exportNoScopes"))
      return
    }
    try {
      const outcome = await downloadFile(
        `cognia-appearance-${stamp()}.json`,
        exportAppearanceConfig(settings ?? {}, { scopes, includeLocation }),
        "application/json"
      )
      if (outcome.kind === "error") {
        toast.error(t("exportFailed", { message: outcome.message }))
      } else if (outcome.kind !== "cancelled") {
        setExportOpen(false)
        toast.success(t("exportSuccess"))
      }
    } catch (err) {
      toast.error(t("exportFailed", { message: (err as Error).message }))
    }
  }

  const handleFile = async (file: File | undefined) => {
    if (!file) return
    try {
      setPending(importAppearanceConfig(await file.text()))
    } catch (err) {
      toast.error(t("importInvalid", { message: (err as Error).message }))
    }
  }

  const confirmImport = async () => {
    if (!pending) return
    const count = countConfigKeys(pending)
    const previousSnapshot = capturePreviousValues(settings, pending)
    await save(pending)
    toast.success(t("importSuccess", { count }), {
      action: {
        label: t("undo"),
        onClick: () => {
          void save(previousSnapshot).then(() => {
            toast.success(t("undoSuccess"))
          })
        },
      },
    })
    setPending(null)
  }

  const diffEntries = pending ? diffAppearancePatch(settings, pending) : []
  const changedEntries = diffEntries.filter((e) => e.changed)
  const unchangedCount = diffEntries.length - changedEntries.length
  const hasActiveCustomCss = Boolean(pending?.customCssEnabled && pending?.customCss)

  return (
    <div className="flex items-center gap-1.5">
      <Popover open={exportOpen} onOpenChange={setExportOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            size="sm"
            className="h-7 gap-1 text-xs"
            data-testid="appearance-export-trigger"
          >
            <DownloadIcon className="size-3" />
            {t("export")}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-72 space-y-3 p-3">
          <div className="space-y-0.5">
            <p className="text-xs font-medium">{t("exportDialogTitle")}</p>
            <p className="text-[11px] text-muted-foreground">{t("exportDialogDescription")}</p>
          </div>
          <div className="space-y-2">
            {APPEARANCE_EXPORT_SCOPES.map((scope) => (
              <label key={scope} className="flex cursor-pointer items-center gap-2 text-xs">
                <Checkbox
                  checked={selectedScopes.has(scope)}
                  onCheckedChange={(v) => toggleScope(scope, Boolean(v))}
                  data-testid={`appearance-export-scope-${scope}`}
                />
                <span>{t(`scopes.${scope}`)}</span>
              </label>
            ))}
          </div>
          {selectedScopes.has("autoMode") && (
            <div className="border-t pt-2">
              <label className="flex cursor-pointer items-start gap-2 text-xs">
                <Checkbox
                  checked={includeLocation}
                  onCheckedChange={(v) => setIncludeLocation(Boolean(v))}
                  className="mt-0.5"
                  data-testid="appearance-export-include-location"
                />
                <span className="space-y-0.5">
                  <Label className="cursor-pointer text-xs font-normal">
                    {t("exportIncludeLocation")}
                  </Label>
                  <span className="block text-[10px] text-muted-foreground">
                    {t("exportIncludeLocationHint")}
                  </span>
                </span>
              </label>
            </div>
          )}
          <div className="flex justify-end pt-1">
            <Button
              size="sm"
              className="h-7 gap-1 text-xs"
              disabled={selectedScopes.size === 0}
              onClick={() => void handleExport()}
              data-testid="appearance-export-download"
            >
              <DownloadIcon className="size-3" />
              {t("exportDownload")}
            </Button>
          </div>
        </PopoverContent>
      </Popover>

      {/* A label around the input, not a button that `.click()`s a hidden one:
          the tap lands on the file input itself, the same shape as the chat
          attachment picker that opens reliably inside the mobile WebView. */}
      <Button variant="outline" size="sm" className="h-7 cursor-pointer gap-1 text-xs" asChild>
        <label data-testid="appearance-import-trigger">
          <UploadIcon className="size-3" />
          {t("import")}
          <input
            type="file"
            accept={nativeMobile ? undefined : IMPORT_ACCEPT}
            className="sr-only"
            data-testid="appearance-import-input"
            onChange={(e) => {
              void handleFile(e.target.files?.[0])
              // Reset so re-selecting the same file fires `change` again.
              e.target.value = ""
            }}
          />
        </label>
      </Button>
      <AlertDialog open={pending !== null} onOpenChange={(open) => !open && setPending(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("confirm.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("confirm.body", { count: pending ? countConfigKeys(pending) : 0 })}
            </AlertDialogDescription>
          </AlertDialogHeader>

          {pending && (
            <div className="space-y-2 text-xs" data-testid="appearance-import-diff">
              {changedEntries.length > 0 ? (
                <div className="space-y-1.5">
                  <p className="font-medium text-foreground">
                    {t("confirm.changesSummary", { changed: changedEntries.length })}
                    {unchangedCount > 0
                      ? ` · ${t("confirm.unchangedCount", { count: unchangedCount })}`
                      : ""}
                  </p>
                  <ul className="max-h-36 space-y-1 overflow-y-auto rounded-md border bg-muted/40 p-2 font-mono text-[11px]">
                    {changedEntries.map((entry) => (
                      <li key={entry.key} className="truncate">
                        {entry.key}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <p className="text-muted-foreground">{t("confirm.noChanges")}</p>
              )}

              {hasActiveCustomCss && (
                <Surface
                  className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-2 text-[11px]"
                  data-testid="appearance-import-css-warning"
                >
                  <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
                  <span>{t("confirm.customCssWarning")}</span>
                </Surface>
              )}
            </div>
          )}

          <AlertDialogFooter>
            <AlertDialogCancel>{t("confirm.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirmImport()}>
              {t("confirm.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
