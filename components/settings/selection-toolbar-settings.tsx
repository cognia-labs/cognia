"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"
import { ScanTextIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import {
  getSelectionToolbarStatus,
  type SelectionToolbarStatus,
} from "@/lib/tauri/selection-toolbar"
import {
  SELECTION_CONTEXTUAL_ACTIONS_PREF,
  SELECTION_TRANSLATE_LOCALE_PREF,
  TARGET_LOCALES,
  initialTargetLocale,
  type TargetLocale,
} from "@/components/selection-toolbar/selection-toolbar-actions"
import {
  defaultSearchEngine,
  isSearchEngineId,
  SEARCH_ENGINES,
  SELECTION_SEARCH_ENGINE_PREF,
  type SearchEngineId,
} from "@/lib/selection/search-engines"
import {
  parseAppRules,
  parseHostnameRules,
  type SelectionToolbarMode,
} from "@/lib/selection/preferences"
import {
  readSelectionToolbarPreferences,
  saveSelectionToolbarExclusions,
  SelectionToolbarChangeError,
  setSelectionToolbarMode,
  type SelectionToolbarPreferences,
} from "@/lib/selection/toolbar-lifecycle"
import { readPref, writePref } from "@/lib/tauri/store"
import { SelectionActionManager } from "./selection-action-manager"
import { SelectionToolbarHealth } from "./selection-toolbar-health"

interface LoadedSettings extends SelectionToolbarPreferences {
  translateLocale: TargetLocale
  contextualEnabled: boolean
  searchEngine: SearchEngineId
}

type Exclusion = "disabledApps" | "disabledSites"

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function readSettings(locale: string): Promise<LoadedSettings> {
  const [toolbar, translateLocale, contextual, searchEngine] = await Promise.all([
    readSelectionToolbarPreferences(),
    readPref(SELECTION_TRANSLATE_LOCALE_PREF),
    readPref(SELECTION_CONTEXTUAL_ACTIONS_PREF),
    readPref(SELECTION_SEARCH_ENGINE_PREF),
  ])
  return {
    ...toolbar,
    translateLocale: TARGET_LOCALES.includes(translateLocale as TargetLocale)
      ? (translateLocale as TargetLocale)
      : initialTargetLocale(locale),
    contextualEnabled: contextual !== false,
    searchEngine: isSearchEngineId(searchEngine) ? searchEngine : defaultSearchEngine(locale),
  }
}

export function SelectionToolbarSettings() {
  const t = useTranslations("settings.desktop.selectionToolbar")
  const locale = useLocale()
  const [settings, setSettings] = useState<LoadedSettings | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [status, setStatus] = useState<SelectionToolbarStatus | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)

  const refreshStatus = useCallback(
    () =>
      getSelectionToolbarStatus().then(
        (next) => {
          setStatus(next)
          setStatusError(null)
        },
        (error) => setStatusError(errorText(error))
      ),
    []
  )

  useEffect(() => {
    let alive = true
    readSettings(locale).then(
      (next) => {
        if (!alive) return
        setSettings(next)
        setLoadError(null)
      },
      (error) => {
        if (alive) setLoadError(errorText(error))
      }
    )
    return () => {
      alive = false
    }
  }, [attempt, locale])

  // Permissions are granted in the system settings, so look again on return.
  useEffect(() => {
    void refreshStatus()
    const onFocus = () => void refreshStatus()
    window.addEventListener("focus", onFocus)
    return () => window.removeEventListener("focus", onFocus)
  }, [refreshStatus])

  return (
    <section className="space-y-3 rounded-md border p-4">
      <div className="space-y-1">
        <Label className="flex items-center gap-2 text-sm">
          <ScanTextIcon className="size-3.5" />
          {t("title")}
        </Label>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
        <p className="text-xs text-muted-foreground">{t("rememberScopeHint")}</p>
      </div>
      {statusError ? (
        <LoadFailure
          message={t("statusFailed", { reason: statusError })}
          onRetry={() => void refreshStatus()}
        />
      ) : null}
      {loadError ? (
        <LoadFailure
          message={t("loadFailed", { reason: loadError })}
          onRetry={() => setAttempt((current) => current + 1)}
        />
      ) : settings ? (
        <SelectionToolbarForm
          initial={settings}
          status={status}
          onStatus={setStatus}
          refreshStatus={refreshStatus}
        />
      ) : null}
      <SelectionActionManager replaceAvailable={status?.replaceAvailable ?? false} />
    </section>
  )
}

function LoadFailure({ message, onRetry }: { message: string; onRetry: () => void }) {
  const t = useTranslations("settings.desktop.selectionToolbar")
  return (
    <div role="alert" className="flex items-center justify-between gap-3 text-xs text-destructive">
      <span>{message}</span>
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>
        {t("retry")}
      </Button>
    </div>
  )
}

function SelectionToolbarForm({
  initial,
  status,
  onStatus,
  refreshStatus,
}: {
  initial: LoadedSettings
  status: SelectionToolbarStatus | null
  onStatus: (status: SelectionToolbarStatus) => void
  refreshStatus: () => Promise<void>
}) {
  const t = useTranslations("settings.desktop.selectionToolbar")
  const tToolbar = useTranslations("selectionToolbar")
  /** What is saved. The two textareas hold drafts until their own button saves them. */
  const [saved, setSaved] = useState(initial)
  const [drafts, setDrafts] = useState<Record<Exclusion, string>>({
    disabledApps: initial.disabledApps.join("\n"),
    disabledSites: initial.disabledSites.join("\n"),
  })
  const [rejectedSites, setRejectedSites] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const latestChange = useRef(0)
  const unsupported = status?.supported === false

  const changeMode = async (mode: SelectionToolbarMode) => {
    const change = ++latestChange.current
    const previous = saved
    setSaved((current) => ({
      ...current,
      mode,
      activeMode: mode === "off" ? current.activeMode : mode,
    }))
    setBusy(true)
    try {
      const next = await setSelectionToolbarMode(mode)
      if (next) onStatus(next)
    } catch (error) {
      const step = error instanceof SelectionToolbarChangeError ? error.step : "start"
      // Nothing was started when the choice could not be saved. A choice that
      // was saved stays: the status below says the app is not following it.
      if (step === "save" && mode !== "off" && change === latestChange.current) {
        setSaved((current) => ({
          ...current,
          mode: previous.mode,
          activeMode: previous.activeMode,
        }))
      }
      const failure =
        step === "save"
          ? mode === "off"
            ? "offNotSaved"
            : "saveFailed"
          : step === "stop"
            ? "disableFailed"
            : "enableFailed"
      toast.error(t(failure), { description: errorText(error) })
      await refreshStatus()
    } finally {
      if (change === latestChange.current) setBusy(false)
    }
  }

  const saveExclusions = async (kind: Exclusion, rules: string[]): Promise<boolean> => {
    try {
      const next = await saveSelectionToolbarExclusions({ [kind]: rules })
      setSaved((current) => ({ ...current, [kind]: rules }))
      if (next) onStatus(next)
      return true
    } catch (error) {
      const notSaved = error instanceof SelectionToolbarChangeError && error.step === "save"
      if (!notSaved) setSaved((current) => ({ ...current, [kind]: rules }))
      toast.error(t(notSaved ? "saveFailed" : "enableFailed"), { description: errorText(error) })
      await refreshStatus()
      return !notSaved
    }
  }

  const saveApps = async () => {
    const apps = parseAppRules(drafts.disabledApps.split("\n"))
    if (await saveExclusions("disabledApps", apps)) {
      setDrafts((current) => ({ ...current, disabledApps: apps.join("\n") }))
    }
  }

  const saveSites = async () => {
    const { rules, rejected } = parseHostnameRules(drafts.disabledSites.split("\n"))
    if (await saveExclusions("disabledSites", rules)) {
      // Lines that cannot be enforced stay in the box so they can be corrected.
      setDrafts((current) => ({ ...current, disabledSites: [...rules, ...rejected].join("\n") }))
    }
    setRejectedSites(rejected)
  }

  /** Works from the saved list, so an unfinished draft is not saved along with it. */
  const excludeApp = async (app: string) => {
    if (!(await saveExclusions("disabledApps", parseAppRules([...saved.disabledApps, app])))) return
    setDrafts((current) => ({
      ...current,
      disabledApps: parseAppRules([...current.disabledApps.split("\n"), app]).join("\n"),
    }))
  }

  const saveChoice = async <Key extends "translateLocale" | "contextualEnabled" | "searchEngine">(
    key: Key,
    pref: string,
    value: LoadedSettings[Key]
  ) => {
    const previous = saved[key]
    setSaved((current) => ({ ...current, [key]: value }))
    try {
      await writePref(pref, value)
    } catch (error) {
      setSaved((current) => (current[key] === value ? { ...current, [key]: previous } : current))
      toast.error(t("saveFailed"), { description: errorText(error) })
    }
  }

  const dirty = (kind: Exclusion) => drafts[kind].trim() !== saved[kind].join("\n")

  return (
    <>
      <div className="flex items-center justify-between gap-4">
        <p className="text-xs text-muted-foreground">
          {unsupported ? t("states.unsupported") : t("toggleHint")}
        </p>
        <Switch
          checked={saved.mode !== "off"}
          disabled={unsupported}
          onCheckedChange={(next) => void changeMode(next ? saved.activeMode : "off")}
          aria-label={t("toggle")}
        />
      </div>
      <div className="space-y-2 border-t pt-3">
        <Label htmlFor="selection-toolbar-mode" className="text-xs">
          {t("mode")}
        </Label>
        <Select
          value={saved.mode}
          disabled={unsupported}
          onValueChange={(next) => void changeMode(next as SelectionToolbarMode)}
        >
          <SelectTrigger
            id="selection-toolbar-mode"
            aria-label={t("mode")}
            size="sm"
            className="w-56"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="off">{t("modes.off")}</SelectItem>
            <SelectItem value="automatic">{t("modes.automatic")}</SelectItem>
            <SelectItem value="manual">{t("modes.manual")}</SelectItem>
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">{t("modeHint")}</p>
      </div>
      <div className="space-y-2 border-t pt-3">
        <Label htmlFor="selection-toolbar-translate-locale" className="text-xs">
          {t("translateLanguage")}
        </Label>
        <Select
          value={saved.translateLocale}
          onValueChange={(next) =>
            void saveChoice(
              "translateLocale",
              SELECTION_TRANSLATE_LOCALE_PREF,
              next as TargetLocale
            )
          }
        >
          <SelectTrigger
            aria-label={t("translateLanguage")}
            id="selection-toolbar-translate-locale"
            size="sm"
            className="w-56"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TARGET_LOCALES.map((target) => (
              <SelectItem key={target} value={target}>
                {tToolbar(`languages.${target}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">{t("translateLanguageHint")}</p>
      </div>
      <div className="space-y-3 border-t pt-3">
        <div className="flex items-center justify-between gap-3">
          <div>
            <Label className="text-xs">{t("contextualActions")}</Label>
            <p className="text-xs text-muted-foreground">{t("contextualActionsHint")}</p>
          </div>
          <Switch
            checked={saved.contextualEnabled}
            onCheckedChange={(next) =>
              void saveChoice("contextualEnabled", SELECTION_CONTEXTUAL_ACTIONS_PREF, next)
            }
            aria-label={t("contextualActions")}
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="selection-toolbar-search-engine" className="text-xs">
            {t("searchEngine")}
          </Label>
          <Select
            value={saved.searchEngine}
            onValueChange={(next) =>
              void saveChoice("searchEngine", SELECTION_SEARCH_ENGINE_PREF, next as SearchEngineId)
            }
          >
            <SelectTrigger
              aria-label={t("searchEngine")}
              id="selection-toolbar-search-engine"
              size="sm"
              className="w-56"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {SEARCH_ENGINES.map((engine) => (
                <SelectItem key={engine} value={engine}>
                  {t(`searchEngines.${engine}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      <ExclusionField
        id="selection-toolbar-disabled-apps"
        label={t("disabledApps")}
        placeholder={t("disabledAppsPlaceholder")}
        hint={t("disabledAppsHint")}
        saveLabel={t("saveDisabledApps")}
        value={drafts.disabledApps}
        unsaved={dirty("disabledApps")}
        onChange={(value) => setDrafts((current) => ({ ...current, disabledApps: value }))}
        onSave={() => void saveApps()}
      />
      <ExclusionField
        id="selection-toolbar-disabled-sites"
        label={t("disabledSites")}
        placeholder={t("disabledSitesPlaceholder")}
        hint={t("disabledSitesHint")}
        saveLabel={t("saveDisabledSites")}
        value={drafts.disabledSites}
        unsaved={rejectedSites.length === 0 && dirty("disabledSites")}
        rejected={rejectedSites}
        onChange={(value) => {
          setRejectedSites([])
          setDrafts((current) => ({ ...current, disabledSites: value }))
        }}
        onSave={() => void saveSites()}
      />
      {status ? (
        <SelectionToolbarHealth
          mode={saved.mode}
          status={status}
          busy={busy}
          onRefresh={() => void refreshStatus()}
          onReapply={() => void changeMode(saved.mode)}
          onExcludeApp={(app) => void excludeApp(app)}
        />
      ) : null}
    </>
  )
}

function ExclusionField({
  id,
  label,
  placeholder,
  hint,
  saveLabel,
  value,
  unsaved,
  rejected = [],
  onChange,
  onSave,
}: {
  id: string
  label: string
  placeholder: string
  hint: string
  saveLabel: string
  value: string
  unsaved: boolean
  rejected?: readonly string[]
  onChange: (value: string) => void
  onSave: () => void
}) {
  const t = useTranslations("settings.desktop.selectionToolbar")
  return (
    <div className="space-y-2 border-t pt-3">
      <Label htmlFor={id} className="text-xs">
        {label}
      </Label>
      <Textarea
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-invalid={rejected.length > 0}
        aria-describedby={rejected.length > 0 ? `${id}-rejected` : undefined}
        className="min-h-20 text-xs"
      />
      {rejected.length > 0 ? (
        <div id={`${id}-rejected`} role="alert" className="text-xs text-destructive">
          <p>{t("rejectedSites")}</p>
          <ul className="list-disc pl-4">
            {rejected.map((line) => (
              <li key={line} className="break-all">
                {line}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          {hint}
          {unsaved ? <span className="block text-foreground">{t("unsaved")}</span> : null}
        </p>
        <Button type="button" size="sm" variant="outline" onClick={onSave}>
          {saveLabel}
        </Button>
      </div>
    </div>
  )
}

export default SelectionToolbarSettings
