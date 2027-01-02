"use client"

/**
 * Settings → Appearance → Palette: light or dark, the accent colour, and every
 * palette as a picture. Making or changing one opens the editor in its place,
 * named in the URL so Back and a reload keep it.
 */
import { useState } from "react"
import { useRouter, useSearchParams } from "next/navigation"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { FileCode2Icon, FileJsonIcon, PlusIcon, UploadIcon } from "lucide-react"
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { ThemeMode } from "@/lib/appearance/active-theme-variant"
import { exportThemeToJson, importThemeFromJson } from "@/lib/appearance/theme-export"
import { downloadFile } from "@/lib/files/download"
import { exportFilenameStem } from "@/lib/files/export-filename"
import { clonePluginTheme } from "@/lib/theme/theme-pack-applier"
import { useSettingsStore } from "@/stores/settings"
import type { CustomTheme } from "@cognia/plugin-contract/types/plugin/plugin"
import { AccentRow } from "../components/accent-row"
import { AppearanceModePicker } from "../components/appearance-mode-picker"
import { FileMenuItem } from "../components/file-menu-item"
import { PaletteGallery } from "../components/palette-gallery"
import { PanelFrame } from "../components/panel-frame"
import { newPaletteDraft, paletteDraftFrom, type PaletteDraft } from "../palette-draft"
import { themeEntryTokens, type ThemeEntry } from "../theme-library"
import { useThemeLibrary, type ThemeLibrary } from "../use-theme-library"
import { VscodeImportDialog } from "../vscode-import-dialog"
import { PaletteEditor } from "./palette-editor"

/** `new`, or the key of the theme to edit (a saved one) or start a copy from. */
const EDITOR_PARAM = "palette"
const NEW_PALETTE = "new"

/** The theme as a new row of the user's own. */
function asOwnTheme(entry: ThemeEntry, library: ThemeLibrary): Omit<CustomTheme, "id"> {
  if (entry.plugin) return clonePluginTheme(entry.plugin, library.pluginThemes)
  const { saved } = entry
  // `ownerPluginId` stays behind: a plugin deletes the rows it owns.
  return {
    name: entry.name,
    baseVariant: saved?.baseVariant ?? "light",
    derivedVariant: saved?.derivedVariant,
    tokens: themeEntryTokens(entry),
    recipe: saved?.recipe,
    cssVars: saved?.cssVars,
    sourcePluginId: saved?.sourcePluginId,
  }
}

export function PalettePanel() {
  const t = useTranslations("settings.appearance.palettes")
  const router = useRouter()
  const searchParams = useSearchParams()
  const library = useThemeLibrary()
  const [slot, setSlot] = useState<ThemeMode>(library.mode)
  const chooseTheme = useSettingsStore((s) => s.chooseTheme)
  const createCustomTheme = useSettingsStore((s) => s.createCustomTheme)
  const deleteCustomTheme = useSettingsStore((s) => s.deleteCustomTheme)

  const [importing, setImporting] = useState(false)
  const [importMenu, setImportMenu] = useState(false)
  const [deleting, setDeleting] = useState<ThemeEntry | null>(null)
  const [disabling, setDisabling] = useState<ThemeEntry | null>(null)

  /** Picks go to one mode while light and dark each have their own. */
  const target = library.paired ? slot : "both"

  const openEditor = (key: string | null) => {
    const next = new URLSearchParams(searchParams.toString())
    if (key) next.set(EDITOR_PARAM, key)
    else next.delete(EDITOR_PARAM)
    router.replace(`?${next.toString()}`, { scroll: false })
  }

  const copyName = (entry: ThemeEntry) => t("copyName", { name: entry.name })

  const exportTheme = async (entry: ThemeEntry) => {
    try {
      const outcome = await downloadFile(
        `${exportFilenameStem(entry.name, "palette")}.cognia-theme.json`,
        exportThemeToJson({ ...asOwnTheme(entry, library), id: entry.choice.id }),
        "application/json"
      )
      if (outcome.kind === "error") throw new Error(outcome.message)
    } catch (error) {
      toast.error(t("exportFailed", { message: (error as Error).message }))
    }
  }

  const importFile = async (file: File) => {
    setImportMenu(false)
    try {
      const theme = importThemeFromJson(await file.text())
      chooseTheme({ kind: "custom", id: createCustomTheme(theme) }, target)
      toast.success(t("imported", { name: theme.name }))
    } catch (error) {
      toast.error(t("importFailed", { message: (error as Error).message }))
    }
  }

  const disablePlugin = async (entry: ThemeEntry) => {
    const pluginId = entry.plugin?.pluginId
    if (!pluginId) return
    try {
      const { getPluginManager } = await import("@/lib/plugin/core/manager")
      await getPluginManager().disablePlugin(pluginId, "user-disable-from-theme-card")
    } catch (error) {
      toast.error(t("disablePlugin.failed", { message: (error as Error).message }))
    }
  }

  const editing = searchParams.get(EDITOR_PARAM)
  const edited = editing ? library.entries.find((entry) => entry.key === editing) : undefined
  const draft: PaletteDraft | null =
    editing === NEW_PALETTE
      ? newPaletteDraft(t("newName"), library.mode)
      : edited?.saved
        ? paletteDraftFrom(edited.saved)
        : edited
          ? paletteDraftFrom(asOwnTheme(edited, library), copyName(edited))
          : null

  if (draft) {
    return (
      <PaletteEditor
        key={editing}
        initial={draft}
        mode={library.paired ? slot : library.mode}
        target={target}
        choices={library.choices}
        onClose={() => openEditor(null)}
      />
    )
  }

  return (
    <PanelFrame
      title={t("heading")}
      actions={
        <>
          <DropdownMenu open={importMenu} onOpenChange={setImportMenu}>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="secondary">
                <UploadIcon />
                {t("import")}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setImporting(true)}>
                <FileCode2Icon />
                {t("importVscode")}
              </DropdownMenuItem>
              <FileMenuItem
                accept=".json,application/json"
                testId="palette-import-input"
                onFile={(file) => void importFile(file)}
              >
                <FileJsonIcon />
                {t("importFile")}
              </FileMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button size="sm" variant="secondary" onClick={() => openEditor(NEW_PALETTE)}>
            <PlusIcon />
            {t("create")}
          </Button>
        </>
      }
    >
      <div className="space-y-7">
        <AppearanceModePicker painted={library.painted} />
        <AccentRow plain={library.plain[library.mode]} mode={library.mode} />
        <PaletteGallery
          library={library}
          slot={slot}
          onSlotChange={setSlot}
          onPairedChange={(paired) =>
            paired
              ? chooseTheme(library.choices.dark, "dark")
              : chooseTheme(library.choices[library.mode], "both")
          }
          onCreate={() => openEditor(NEW_PALETTE)}
          onPick={(entry) => chooseTheme(entry.choice, target)}
          onEdit={(entry) => openEditor(entry.key)}
          onDuplicate={(entry) =>
            createCustomTheme({ ...asOwnTheme(entry, library), name: copyName(entry) })
          }
          onExport={(entry) => void exportTheme(entry)}
          onDelete={setDeleting}
          onDisablePlugin={setDisabling}
        />
      </div>

      <VscodeImportDialog open={importing} onOpenChange={setImporting} target={target} />

      <AlertDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("delete.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("delete.body", { name: deleting?.name ?? "" })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => deleting && deleteCustomTheme(deleting.choice.id)}
            >
              {t("menu.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={disabling !== null} onOpenChange={(open) => !open && setDisabling(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("disablePlugin.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("disablePlugin.body", {
                name: disabling?.plugin?.pluginName ?? disabling?.plugin?.pluginId ?? "",
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={() => disabling && void disablePlugin(disabling)}>
              {t("menu.disablePlugin")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PanelFrame>
  )
}
