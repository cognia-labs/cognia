"use client"

import { useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { useLocale, useTranslations } from "next-intl"
import { toast } from "sonner"
import { ArrowDownIcon, ArrowUpIcon, PinIcon, RotateCcwIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { Toggle } from "@/components/ui/toggle"
import {
  CAPTURE_REGION_ACTION,
  pluginActionDestination,
  REWRITE_ACTION_ID,
  SELECTION_ACTIONS,
  type SelectionActionDestination,
} from "@/components/selection-toolbar/selection-toolbar-actions"
import type { PluginSelectionActionSpec } from "@cognia/plugin-contract/types/plugin/index"
import { useRegionPickerCapabilities } from "@/hooks/chat/use-region-picker-capabilities"
import {
  getQuickActionSnapshot,
  subscribeQuickActions,
} from "@/lib/plugin/registries/quick-action-registry"
import {
  SELECTION_ACTION_LAYOUT_PREF,
  SELECTION_DIRECT_REPLACE_ALLOWLIST_PREF,
} from "@/lib/tauri/selection-toolbar"
import { readPref, writePref } from "@/lib/tauri/store"
import { isSelectionActionEnabled, SELECTION_PIN_CAPACITY } from "@/lib/selection/action-layout"
import {
  normalizeSelectionActionLayout,
  type SelectionActionLayout,
} from "@/lib/selection/preferences"
import {
  configuredActionShortcutId,
  defaultSelectionChord,
  SELECTION_SHORTCUT_DEFAULTS,
} from "@/lib/selection/shortcuts"
import { useShortcutStore } from "@/lib/shortcuts/registry"
import type { Chord } from "@/lib/shortcuts/types"
import { formatKeybinding } from "@/lib/shortcuts/utils"
import { pluginActionTitle } from "@/lib/selection/plugin-catalog"
import { useGlobalShortcutRecorder } from "./shortcuts/use-global-shortcut-recorder"

interface ManagedSelectionAction {
  id: string
  title: string
  /** The one shortcut that runs this action, shared with the Shortcuts page. */
  shortcutId: string
  destination: SelectionActionDestination
  replaceDeclared: boolean
  /** What a plugin's action is given. Unset for Cognia's own. */
  pluginReads?: PluginSelectionActionSpec["input"]
}

interface ManagerPreferences {
  layout: SelectionActionLayout
  directReplace: string[]
}

export function moveSelectionActionId(ids: string[], id: string, delta: -1 | 1): string[] {
  const next = [...ids]
  const index = next.indexOf(id)
  const target = index + delta
  if (index < 0 || target < 0 || target >= next.length) return next
  ;[next[index], next[target]] = [next[target], next[index]]
  return next
}

export function mergeRetainedSelectionActionOrder(
  currentOrder: readonly string[],
  visibleOrder: readonly string[]
): string[] {
  const visible = new Set(visibleOrder)
  let visibleIndex = 0
  const merged = currentOrder.map((id) => {
    if (!visible.has(id)) return id
    const replacement = visibleOrder[visibleIndex]
    visibleIndex += 1
    return replacement ?? id
  })
  return [...merged, ...visibleOrder.slice(visibleIndex)]
}

export interface SelectionActionManagerProps {
  /**
   * Whether this build carries selection replacement (`SelectionToolbarStatus.
   * replaceAvailable`). False in every shipped build today, so the per-action
   * Direct Replace switch renders disabled with an explanation instead of
   * accepting a preference that nothing can act on.
   */
  replaceAvailable?: boolean
}

export function SelectionActionManager({ replaceAvailable = false }: SelectionActionManagerProps) {
  const t = useTranslations("settings.desktop.selectionToolbar.actionManager")
  const tToolbar = useTranslations("selectionToolbar")
  const locale = useLocale()
  const pluginEntries = useSyncExternalStore(
    subscribeQuickActions,
    getQuickActionSnapshot,
    getQuickActionSnapshot
  )
  const [preferences, setPreferences] = useState<ManagerPreferences | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let alive = true
    Promise.all([
      readPref(SELECTION_ACTION_LAYOUT_PREF),
      readPref(SELECTION_DIRECT_REPLACE_ALLOWLIST_PREF),
    ]).then(
      ([savedLayout, savedDirectReplace]) => {
        if (!alive) return
        setPreferences({
          layout: normalizeSelectionActionLayout(savedLayout),
          directReplace: Array.isArray(savedDirectReplace) ? savedDirectReplace : [],
        })
        setLoadError(null)
      },
      (error) => {
        if (alive) setLoadError(error instanceof Error ? error.message : String(error))
      }
    )
    return () => {
      alive = false
    }
  }, [attempt])

  const hydrated = useShortcutStore((state) => state.hydrated)
  const hydrate = useShortcutStore((state) => state.hydrate)
  const bindings = useShortcutStore((state) => state.bindings)
  const unbind = useShortcutStore((state) => state.unbind)
  useEffect(() => {
    if (!hydrated) void hydrate()
  }, [hydrated, hydrate])
  // The defaults are bound only while the toolbar runs, but stay taken.
  const chords = useMemo<Record<string, Chord>>(
    () => ({
      ...Object.fromEntries(SELECTION_SHORTCUT_DEFAULTS.map(({ id, chord }) => [id, chord])),
      ...bindings,
    }),
    [bindings]
  )
  const { recorder, start, cancel, save, bindChord } = useGlobalShortcutRecorder(chords)
  const ordered = preferences?.layout.ordered

  // "Capture region" is listed only where the toolbar can show it.
  const regionPickerSupported = useRegionPickerCapabilities()?.supported === true
  const actions = useMemo<ManagedSelectionAction[]>(() => {
    const builtIns = [
      ...SELECTION_ACTIONS,
      ...(regionPickerSupported ? [CAPTURE_REGION_ACTION] : []),
    ].map((action) => ({
      id: action.id,
      title: action.labelKey ? tToolbar(action.labelKey) : action.id,
      shortcutId: action.shortcutId ?? configuredActionShortcutId(action.id),
      destination: action.destination,
      replaceDeclared: false,
    }))
    const rewrite: ManagedSelectionAction = {
      id: REWRITE_ACTION_ID,
      title: tToolbar("rewrite.title"),
      shortcutId: configuredActionShortcutId(REWRITE_ACTION_ID),
      destination: "utilityModel",
      replaceDeclared: true,
    }
    const plugins = pluginEntries.flatMap(({ selection, ...entry }) =>
      selection && entry.surfaces.includes("selection")
        ? {
            id: entry.fullId,
            title: pluginActionTitle(entry, locale),
            shortcutId: configuredActionShortcutId(entry.fullId),
            destination: pluginActionDestination(selection.output),
            replaceDeclared: selection.output === "replace",
            pluginReads: selection.input,
          }
        : []
    )
    const byId = new Map<string, ManagedSelectionAction>(
      [...builtIns, rewrite, ...plugins].map((action) => [action.id, action])
    )
    // Copy is always the first button, so it is first here too.
    const order = ["copy", ...(ordered ?? []), ...byId.keys()]
    return [...new Set(order)].flatMap((id) => byId.get(id) ?? [])
  }, [ordered, locale, pluginEntries, regionPickerSupported, tToolbar])

  if (!preferences) {
    return (
      <div className="space-y-2 border-t pt-3">
        <Label className="text-xs">{t("title")}</Label>
        {loadError ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-3 text-xs text-destructive"
          >
            <span>{t("loadFailed", { reason: loadError })}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setAttempt((current) => current + 1)}
            >
              {t("retry")}
            </Button>
          </div>
        ) : null}
      </div>
    )
  }
  const { layout, directReplace } = preferences
  const pinnedShown = actions.filter(
    ({ id }) => id !== "copy" && layout.pinned.includes(id) && isSelectionActionEnabled(layout, id)
  )

  /** Show the change at once; put it back when it could not be saved. */
  const savePreferences = async (pref: string, value: unknown, next: ManagerPreferences) => {
    setPreferences(next)
    try {
      await writePref(pref, value)
    } catch (error) {
      setPreferences((current) => (current === next ? preferences : current))
      toast.error(t("saveFailed"), {
        description: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const saveLayout = (next: SelectionActionLayout) => {
    void savePreferences(SELECTION_ACTION_LAYOUT_PREF, next, { ...preferences, layout: next })
  }

  const toggleList = (key: "hidden" | "pinned", id: string, include: boolean) => {
    if (id === "copy") return
    const values = new Set(layout[key])
    if (include) values.add(id)
    else values.delete(id)
    saveLayout({ ...layout, [key]: [...values] })
  }

  const move = (id: string, delta: -1 | 1) => {
    if (id === "copy") return
    const visibleIds = actions.map((action) => action.id)
    saveLayout({
      ...layout,
      ordered: mergeRetainedSelectionActionOrder(
        layout.ordered,
        moveSelectionActionId(visibleIds, id, delta)
      ),
    })
  }

  const toggleDirectReplace = (id: string, enabled: boolean) => {
    const allowlist = new Set(directReplace)
    if (enabled) allowlist.add(id)
    else allowlist.delete(id)
    const next = [...allowlist]
    void savePreferences(SELECTION_DIRECT_REPLACE_ALLOWLIST_PREF, next, {
      ...preferences,
      directReplace: next,
    })
  }

  /** Back to the built-in chord, or to none for an action that ships without one. */
  const resetShortcut = async (shortcutId: string) => {
    const chord = defaultSelectionChord(shortcutId)
    if (chord) await bindChord(shortcutId, chord)
    else await unbind(shortcutId)
  }
  const ownerTitle = (shortcutId: string) =>
    actions.find((action) => action.shortcutId === shortcutId)?.title ?? shortcutId

  return (
    <div className="space-y-3 border-t pt-3">
      <div>
        <Label className="text-xs">{t("title")}</Label>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
        {pinnedShown.length > SELECTION_PIN_CAPACITY ? (
          <p role="status" className="text-xs text-warning-ink">
            {t("pinnedFull", { capacity: SELECTION_PIN_CAPACITY })}
          </p>
        ) : null}
      </div>
      <div className="space-y-2">
        {actions.map((action, index) => (
          <div
            key={action.id}
            role="group"
            aria-label={action.title}
            className="space-y-2 rounded-md border p-2"
          >
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <p className="break-words text-xs font-medium">{action.title}</p>
                <p className="text-xs text-muted-foreground">
                  {tToolbar(`destinations.${action.destination}`)}
                </p>
                {action.pluginReads ? (
                  <p className="text-xs text-muted-foreground">
                    {t(`reads.${action.pluginReads}`)}
                  </p>
                ) : null}
              </div>
              {action.pluginReads ? (
                <span className="text-[10px] text-muted-foreground">{t("plugin")}</span>
              ) : null}
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                disabled={action.id === "copy" || index <= 1}
                aria-label={t("moveUp", { title: action.title })}
                onClick={() => move(action.id, -1)}
              >
                <ArrowUpIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                disabled={action.id === "copy" || index === actions.length - 1}
                aria-label={t("moveDown", { title: action.title })}
                onClick={() => move(action.id, 1)}
              >
                <ArrowDownIcon className="size-3.5" />
              </Button>
              {/* A pin next to the on/off switch: two switches look the same. */}
              <Toggle
                size="sm"
                pressed={action.id === "copy" || layout.pinned.includes(action.id)}
                disabled={action.id === "copy"}
                onPressedChange={(pinned) => toggleList("pinned", action.id, pinned)}
                aria-label={t("pinned", { title: action.title })}
                title={t("pinned", { title: action.title })}
                className="group"
              >
                <PinIcon className="size-3.5 group-data-[state=on]:fill-current" />
              </Toggle>
              <Switch
                checked={action.id === "copy" || !layout.hidden.includes(action.id)}
                disabled={action.id === "copy"}
                onCheckedChange={(enabled) => toggleList("hidden", action.id, !enabled)}
                aria-label={t("enabled", { title: action.title })}
                title={t("enabled", { title: action.title })}
              />
            </div>
            <div className="flex items-center gap-2">
              <ActionShortcut
                title={action.title}
                chord={chords[action.shortcutId]}
                hasDefault={defaultSelectionChord(action.shortcutId) !== undefined}
                recording={recorder?.id === action.shortcutId ? recorder : null}
                conflictTitle={recorder?.conflict ? ownerTitle(recorder.conflict) : null}
                onRecord={() => start(action.shortcutId)}
                onCancel={cancel}
                onSave={() => void save()}
                onReset={() => void resetShortcut(action.shortcutId)}
              />
            </div>
            {action.replaceDeclared ? (
              <div className="flex items-center justify-between gap-2 text-xs">
                <div>
                  <p>{t("directReplaceLabel")}</p>
                  {replaceAvailable ? null : (
                    <p className="text-muted-foreground">{t("directReplaceUnavailableHint")}</p>
                  )}
                </div>
                <Switch
                  checked={replaceAvailable && directReplace.includes(action.id)}
                  disabled={!replaceAvailable}
                  onCheckedChange={(enabled) => toggleDirectReplace(action.id, enabled)}
                  aria-label={
                    replaceAvailable
                      ? t("directReplace", { title: action.title })
                      : t("directReplaceUnavailable", { title: action.title })
                  }
                />
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  )
}

function ActionShortcut({
  title,
  chord,
  hasDefault,
  recording,
  conflictTitle,
  onRecord,
  onCancel,
  onSave,
  onReset,
}: {
  title: string
  chord: Chord | undefined
  hasDefault: boolean
  recording: { chord: Chord | null } | null
  conflictTitle: string | null
  onRecord: () => void
  onCancel: () => void
  onSave: () => void
  onReset: () => void
}) {
  const t = useTranslations("settings.shortcuts")
  const shown = recording ? recording.chord : chord
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <div className="min-w-0 flex-1 text-xs">
        <span className="font-mono text-muted-foreground">
          {shown
            ? formatKeybinding(shown, undefined, "global")
            : t(recording ? "pressKey" : "notSet")}
        </span>
        {recording && conflictTitle ? (
          <p role="alert" className="text-destructive">
            {t("conflictWith")} {conflictTitle}
          </p>
        ) : null}
      </div>
      {recording ? (
        <>
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            {t("cancel")}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!recording.chord || conflictTitle !== null}
            onClick={onSave}
          >
            {t("save")}
          </Button>
        </>
      ) : (
        <>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={onRecord}
            aria-label={`${t("record")}: ${title}`}
          >
            {t("record")}
          </Button>
          {hasDefault || chord ? (
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              onClick={onReset}
              aria-label={`${t(hasDefault ? "resetItem" : "clear")}: ${title}`}
            >
              <RotateCcwIcon className="size-3.5" />
            </Button>
          ) : null}
        </>
      )}
    </div>
  )
}

export default SelectionActionManager
