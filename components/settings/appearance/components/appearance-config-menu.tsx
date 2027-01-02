"use client"

/**
 * Take the whole look along: export every appearance setting to a file, or
 * bring one in.
 *
 * Exporting lets the user leave categories out, and leaves the sunset
 * coordinates out until asked. An import is checked key by key before it can be
 * applied, says what it would change, and can be undone from the toast.
 */
import { useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { AlertTriangleIcon, ArrowDownUpIcon, DownloadIcon, UploadIcon } from "lucide-react"
import { Surface } from "@/components/surface/surface"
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
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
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
import { downloadFile } from "@/lib/files/download"
import { useSettingsStore } from "@/stores/settings"
import type { AppSettings } from "@cognia/agent-config-types"
import { FileMenuItem } from "./file-menu-item"

/** yyyymmdd-hhmm, so the files sort by when they were made. */
function stamp(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

function valuesBefore(
  settings: Partial<AppSettings> | null,
  patch: AppearanceConfigPatch
): Partial<AppSettings> {
  const keys = Object.keys(patch) as AppearanceConfigKey[]
  return Object.fromEntries(keys.map((key) => [key, settings?.[key]]))
}

export function AppearanceConfigMenu() {
  const t = useTranslations("settings.appearance.io")
  const settings = useSettingsStore((s) => s.settings)
  const save = useSettingsStore((s) => s.save)
  const [menuOpen, setMenuOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [pending, setPending] = useState<AppearanceConfigPatch | null>(null)

  const readFile = async (file: File) => {
    setMenuOpen(false)
    try {
      setPending(importAppearanceConfig(await file.text()))
    } catch (error) {
      toast.error(t("importInvalid", { message: (error as Error).message }))
    }
  }

  const applyImport = async () => {
    if (!pending) return
    const before = valuesBefore(settings, pending)
    await save(pending)
    toast.success(t("importSuccess", { count: countConfigKeys(pending) }), {
      action: {
        label: t("undo"),
        onClick: () => void save(before).then(() => toast.success(t("undoSuccess"))),
      },
    })
    setPending(null)
  }

  return (
    <>
      <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
        <DropdownMenuTrigger asChild>
          {/* Not an ellipsis: the settings header already ends in one, for all settings. */}
          <Button
            variant="ghost"
            size="icon-sm"
            title={t("menu")}
            aria-label={t("menu")}
            data-testid="appearance-config-menu"
          >
            <ArrowDownUpIcon />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setExporting(true)}>
            <DownloadIcon />
            {t("export")}
          </DropdownMenuItem>
          <FileMenuItem
            accept="application/json,.json"
            testId="appearance-import-input"
            onFile={(file) => void readFile(file)}
          >
            <UploadIcon />
            {t("import")}
          </FileMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <Dialog open={exporting} onOpenChange={setExporting}>
        <DialogContent className="sm:max-w-sm">
          <ExportForm settings={settings} onDone={() => setExporting(false)} />
        </DialogContent>
      </Dialog>

      <AlertDialog open={pending !== null} onOpenChange={(open) => !open && setPending(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("confirm.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("confirm.body", { count: pending ? countConfigKeys(pending) : 0 })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {pending ? <ImportChanges settings={settings} patch={pending} /> : null}
          <AlertDialogFooter>
            <AlertDialogCancel>{t("confirm.cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void applyImport()}>
              {t("confirm.confirm")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}

function ExportForm({ settings, onDone }: { settings: AppSettings | null; onDone: () => void }) {
  const t = useTranslations("settings.appearance.io")
  const [scopes, setScopes] = useState<readonly AppearanceExportScope[]>(APPEARANCE_EXPORT_SCOPES)
  const [includeLocation, setIncludeLocation] = useState(false)

  const download = async () => {
    try {
      const outcome = await downloadFile(
        `cognia-appearance-${stamp()}.json`,
        exportAppearanceConfig(settings ?? {}, { scopes: [...scopes], includeLocation }),
        "application/json"
      )
      if (outcome.kind === "error") throw new Error(outcome.message)
      if (outcome.kind === "cancelled") return
      onDone()
      toast.success(t("exportSuccess"))
    } catch (error) {
      toast.error(t("exportFailed", { message: (error as Error).message }))
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("exportDialogTitle")}</DialogTitle>
        <DialogDescription>{t("exportDialogDescription")}</DialogDescription>
      </DialogHeader>
      <div className="space-y-2.5 text-sm">
        {APPEARANCE_EXPORT_SCOPES.map((scope) => (
          <label key={scope} className="flex cursor-pointer items-center gap-2.5">
            <Checkbox
              checked={scopes.includes(scope)}
              onCheckedChange={(checked) =>
                setScopes(
                  // Filtered from the full list, so the file's order never depends on the clicks.
                  APPEARANCE_EXPORT_SCOPES.filter((each) =>
                    each === scope ? checked === true : scopes.includes(each)
                  )
                )
              }
              data-testid={`appearance-export-scope-${scope}`}
            />
            {t(`scopes.${scope}`)}
          </label>
        ))}
        {scopes.includes("autoMode") ? (
          <label className="flex cursor-pointer items-start gap-2.5 border-t pt-3">
            <Checkbox
              checked={includeLocation}
              onCheckedChange={(checked) => setIncludeLocation(checked === true)}
              className="mt-0.5"
              data-testid="appearance-export-include-location"
            />
            <span>
              {t("exportIncludeLocation")}
              <span className="block text-xs text-muted-foreground">
                {t("exportIncludeLocationHint")}
              </span>
            </span>
          </label>
        ) : null}
      </div>
      <DialogFooter>
        <Button
          disabled={scopes.length === 0}
          onClick={() => void download()}
          data-testid="appearance-export-download"
        >
          <DownloadIcon />
          {t("exportDownload")}
        </Button>
      </DialogFooter>
    </>
  )
}

function ImportChanges({
  settings,
  patch,
}: {
  settings: AppSettings | null
  patch: AppearanceConfigPatch
}) {
  const t = useTranslations("settings.appearance.io.confirm")
  const entries = diffAppearancePatch(settings, patch)
  const changed = entries.filter((entry) => entry.changed)
  const unchanged = entries.length - changed.length
  return (
    <div className="space-y-2 text-xs" data-testid="appearance-import-diff">
      {changed.length > 0 ? (
        <>
          <p className="font-medium">
            {t("changesSummary", { changed: changed.length })}
            {unchanged > 0 ? (
              <span className="ml-2 font-normal text-muted-foreground">
                {t("unchangedCount", { count: unchanged })}
              </span>
            ) : null}
          </p>
          <ul className="max-h-36 space-y-1 overflow-y-auto rounded-md bg-muted p-2 font-mono">
            {changed.map((entry) => (
              <li key={entry.key} className="truncate">
                {entry.key}
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="text-muted-foreground">{t("noChanges")}</p>
      )}
      {patch.customCssEnabled && patch.customCss ? (
        <Surface
          className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-2"
          data-testid="appearance-import-css-warning"
        >
          <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <span>{t("customCssWarning")}</span>
        </Surface>
      ) : null}
    </div>
  )
}
