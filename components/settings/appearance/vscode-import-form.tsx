"use client"

// Reusable VSCode color theme import form. Same drop-zone / file-picker /
// vsix-picker flow that lives inline in `vscode-import-tab.tsx`, but
// extracted so the Theme tab header can also trigger it (rendered inside
// a dialog by `vscode-import-dialog.tsx`). The history list stays in
// `vscode-import-tab.tsx` — that's tab-specific.

import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Surface } from "@/components/surface/surface"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Loader2Icon, UploadIcon } from "lucide-react"
import {
  importVscodeThemeJson,
  readVsix,
  type ParsedTheme,
  type VsixManifest,
} from "@/lib/appearance"
import { deriveOppositeVariant } from "@/lib/appearance/derive-variant"
import { useSettingsStore } from "@/stores/settings"
import {
  importedThemeSourceKey,
  type ImportedThemeRecord,
} from "@cognia/plugin-contract/types/appearance/index"
import type { CustomTheme, ThemeColors } from "@cognia/plugin-contract/types/plugin/plugin"
import { cn } from "@/lib/utils"

interface PendingImportItem {
  parsed: ParsedTheme
  origin: ImportedThemeRecord["origin"]
  seed: Omit<CustomTheme, "id">
  sourceKey: string
  fingerprint: string
}

interface ConflictState {
  item: PendingImportItem
  existingTheme: CustomTheme
  reason: "edited" | "different"
  remaining: PendingImportItem[]
  importedSoFar: number
  lastId: string | null
}

type Stage =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "vsix-pick"; manifest: VsixManifest; selected: Set<number>; vsixName: string }
  | { kind: "conflict"; conflict: ConflictState }
  | { kind: "done"; importedCount: number }

const PARSE_TIMEOUT_MS = 30_000

/** Deterministic fingerprint of a theme's name, baseVariant, and token maps. */
export function fingerprintThemeContent(theme: {
  name: string
  baseVariant?: "light" | "dark"
  tokens?: { light: Partial<ThemeColors>; dark: Partial<ThemeColors> }
}): string {
  const sortTokens = (side: Partial<ThemeColors> | undefined) => {
    if (!side || typeof side !== "object") return []
    return Object.entries(side)
      .filter(([, v]) => typeof v === "string")
      .sort(([a], [b]) => a.localeCompare(b))
  }
  return JSON.stringify({
    name: theme.name,
    baseVariant: theme.baseVariant ?? null,
    light: sortTokens(theme.tokens?.light),
    dark: sortTokens(theme.tokens?.dark),
  })
}

export interface VscodeImportFormProps {
  /**
   * Optional callback fired after a successful import. Used by the dialog
   * surface to auto-close. The tab surface omits this so the form stays
   * open and the user can keep importing.
   */
  onComplete?: (importedCount: number) => void
  /** Whether to show the description blurb. Defaults to true. */
  showDescription?: boolean
}

export function VscodeImportForm({ onComplete, showDescription = true }: VscodeImportFormProps) {
  const t = useTranslations("settings.appearance.vscode")
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [stage, setStage] = useState<Stage>({ kind: "idle" })
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(
    () => () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current)
    },
    []
  )

  const createCustomTheme = useSettingsStore((s) => s.createCustomTheme)
  const updateCustomTheme = useSettingsStore((s) => s.updateCustomTheme)
  const setActive = useSettingsStore((s) => s.setActiveCustomTheme)
  const addImportedTheme = useSettingsStore((s) => s.addImportedTheme)
  const importedRecords = useSettingsStore((s) => s.settings?.importedVscodeThemes)
  const customThemes = useSettingsStore((s) => s.settings?.customThemes)

  const buildPendingItem = (
    parsed: ParsedTheme,
    origin: ImportedThemeRecord["origin"]
  ): PendingImportItem => {
    if (parsed.emptyColors || parsed.matchedCount === 0) {
      throw new Error(t("errorNoColors"))
    }
    const baseVariant: "light" | "dark" = parsed.theme.isDark ? "dark" : "light"
    const opposite: "light" | "dark" = baseVariant === "dark" ? "light" : "dark"
    const tokens = {
      [baseVariant]: parsed.theme.colors,
      [opposite]: deriveOppositeVariant(parsed.theme.colors, baseVariant),
    } as { light: ThemeColors; dark: ThemeColors }
    const seed: Omit<CustomTheme, "id"> = {
      name: parsed.theme.name,
      baseVariant,
      derivedVariant: opposite,
      tokens,
    }
    const sourceKey = importedThemeSourceKey(origin, parsed.theme.name)
    const fingerprint = fingerprintThemeContent(seed)
    return { parsed, origin, seed, sourceKey, fingerprint }
  }

  const writeTheme = async (
    item: PendingImportItem,
    mode: "create" | "overwrite" | "copy",
    existingId?: string
  ): Promise<string> => {
    let finalId: string
    let recordSourceKey = item.sourceKey
    let recordName = item.parsed.theme.name
    if (mode === "overwrite" && existingId) {
      updateCustomTheme(existingId, item.seed)
      finalId = existingId
    } else if (mode === "copy") {
      recordName = t("conflict.copySuffix", { name: item.parsed.theme.name })
      finalId = createCustomTheme({ ...item.seed, name: recordName })
      recordSourceKey = `${item.sourceKey}#${finalId}`
    } else {
      finalId = createCustomTheme(item.seed)
    }

    await addImportedTheme({
      customThemeId: finalId,
      sourceKey: recordSourceKey,
      sourceName: recordName,
      sourceVariant: item.parsed.theme.isDark ? "dark" : "light",
      importedAt: Date.now(),
      importedFingerprint: item.fingerprint,
      origin: item.origin,
    })
    return finalId
  }

  const processQueue = async (
    items: PendingImportItem[],
    importedSoFar: number,
    lastId: string | null
  ) => {
    let imported = importedSoFar
    let latestId = lastId
    const records = Array.isArray(importedRecords) ? importedRecords : []
    const themes = Array.isArray(customThemes) ? customThemes : []

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]
      const existingRecord = records.find((r) => r.sourceKey === item.sourceKey)
      // Verify the referenced CustomTheme still exists; a deleted theme leaves
      // no target for `updateCustomTheme` and must be freshly created instead.
      const existingTheme = existingRecord
        ? themes.find((th) => th.id === existingRecord.customThemeId)
        : undefined

      if (existingRecord && existingTheme) {
        const currentFp = fingerprintThemeContent(existingTheme)
        const recordedFp = existingRecord.importedFingerprint
        const exactUneditedMatch =
          recordedFp !== undefined && currentFp === recordedFp && item.fingerprint === recordedFp
        if (exactUneditedMatch) {
          latestId = await writeTheme(item, "overwrite", existingTheme.id)
          imported += 1
          continue
        }
        const reason: "edited" | "different" =
          recordedFp !== undefined && currentFp !== recordedFp ? "edited" : "different"
        setStage({
          kind: "conflict",
          conflict: {
            item,
            existingTheme,
            reason,
            remaining: items.slice(i + 1),
            importedSoFar: imported,
            lastId: latestId,
          },
        })
        return
      }

      latestId = await writeTheme(item, "create")
      imported += 1
    }

    if (latestId) await setActive(latestId)
    setStage({ kind: "done", importedCount: imported })
    onComplete?.(imported)
  }

  const resolveConflict = async (choice: "overwrite" | "copy") => {
    if (stage.kind !== "conflict") return
    const { conflict } = stage
    setStage({ kind: "loading" })
    setError(null)
    try {
      const id = await writeTheme(conflict.item, choice, conflict.existingTheme.id)
      await processQueue(conflict.remaining, conflict.importedSoFar + 1, id)
    } catch (err) {
      setError((err as Error).message)
      setStage({ kind: "idle" })
    }
  }

  const handleFile = async (file: File) => {
    setStage({ kind: "loading" })
    setError(null)
    if (timeoutRef.current) clearTimeout(timeoutRef.current)
    timeoutRef.current = setTimeout(() => {
      setError(t("timeout"))
      setStage({ kind: "idle" })
    }, PARSE_TIMEOUT_MS)
    try {
      if (file.name.toLowerCase().endsWith(".vsix")) {
        const buf = new Uint8Array(await file.arrayBuffer())
        const manifest = await readVsix(buf)
        setStage({
          kind: "vsix-pick",
          manifest,
          selected: new Set(manifest.themes.map((_, idx) => idx)),
          vsixName: file.name,
        })
        return
      }
      const text = await file.text()
      const parsed = importVscodeThemeJson(text)
      const item = buildPendingItem(parsed, {
        kind: "json",
        fileName: file.name,
      })
      await processQueue([item], 0, null)
    } catch (err) {
      setError((err as Error).message)
      setStage({ kind: "idle" })
    } finally {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current)
        timeoutRef.current = null
      }
    }
  }

  const finishVsix = async () => {
    if (stage.kind !== "vsix-pick") return
    const { manifest, selected, vsixName } = stage
    setStage({ kind: "loading" })
    setError(null)
    try {
      const items: PendingImportItem[] = []
      for (let idx = 0; idx < manifest.themes.length; idx += 1) {
        if (!selected.has(idx)) continue
        const entry = manifest.themes[idx]
        items.push(
          buildPendingItem(entry.parsed, {
            kind: "vsix",
            vsixName,
            themePath: entry.path,
            ...(manifest.name ? { extensionId: manifest.name } : {}),
          })
        )
      }
      await processQueue(items, 0, null)
    } catch (err) {
      setError((err as Error).message)
      setStage({ kind: "idle" })
    }
  }

  return (
    <div className="space-y-4">
      {showDescription && <p className="text-xs text-muted-foreground">{t("description")}</p>}

      {error && (
        <Alert variant="destructive">
          <AlertTitle>{t("errorTitle")}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <div
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault()
          const file = e.dataTransfer.files[0]
          if (file) void handleFile(file)
        }}
        className={cn(
          "flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed p-6 text-center text-sm"
        )}
      >
        <Input
          ref={inputRef}
          type="file"
          accept=".json,.vsix"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0]
            if (file) void handleFile(file)
            e.target.value = ""
          }}
        />
        <div className="flex items-center gap-2 text-muted-foreground">
          <UploadIcon className="size-4" />
          <span>{t("drop")}</span>
        </div>
        <Button size="sm" variant="outline" onClick={() => inputRef.current?.click()}>
          {t("browse")}
        </Button>
      </div>

      {stage.kind === "loading" && (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2Icon className="size-3 animate-spin" />…
        </p>
      )}
      {stage.kind === "done" && (
        <p className="text-xs text-muted-foreground">
          {t("imported", { count: stage.importedCount })}
        </p>
      )}

      {stage.kind === "conflict" && (
        <Surface
          className="space-y-3 rounded-md border border-warning/40 bg-warning/5 p-3"
          data-testid="vscode-import-conflict"
        >
          <div className="space-y-1">
            <p className="text-xs font-medium">{t("conflict.title")}</p>
            <p className="text-xs text-muted-foreground">
              {stage.conflict.reason === "edited"
                ? t("conflict.bodyEdited", { name: stage.conflict.existingTheme.name })
                : t("conflict.bodyDifferent", { name: stage.conflict.existingTheme.name })}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="default"
              onClick={() => void resolveConflict("copy")}
              data-testid="vscode-conflict-copy"
            >
              {t("conflict.importCopy")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void resolveConflict("overwrite")}
              data-testid="vscode-conflict-overwrite"
            >
              {t("conflict.overwrite")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setStage({ kind: "idle" })}>
              {t("cancelButton")}
            </Button>
          </div>
        </Surface>
      )}

      {stage.kind === "vsix-pick" && (
        <div className="space-y-2 rounded-md border p-3">
          <Label className="text-xs">{t("selectThemes")}</Label>
          <ul className="space-y-1">
            {stage.manifest.themes.map((entry, idx) => {
              const checked = stage.selected.has(idx)
              return (
                <li key={entry.path} className="flex items-center gap-2">
                  <Checkbox
                    checked={checked}
                    onCheckedChange={(value) => {
                      const next = new Set(stage.selected)
                      if (value) next.add(idx)
                      else next.delete(idx)
                      setStage({ ...stage, selected: next })
                    }}
                    aria-label={entry.label}
                  />
                  <span className="text-xs">{entry.label}</span>
                  <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                    {entry.path}
                  </span>
                </li>
              )
            })}
          </ul>
          <div className="flex gap-2 pt-2">
            <Button
              size="sm"
              onClick={() => void finishVsix()}
              disabled={stage.selected.size === 0}
            >
              {t("importButton")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setStage({ kind: "idle" })}>
              {t("cancelButton")}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
