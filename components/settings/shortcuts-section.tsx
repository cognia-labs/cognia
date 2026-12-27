"use client"

import { useEffect } from "react"
import { useTranslations } from "next-intl"
import { KeyboardIcon, RotateCcwIcon } from "lucide-react"
import { isTauri } from "@/lib/tauri"
import {
  PET_CARD_COMMAND_ID,
  PET_WINDOW_ACTION_COMMAND_IDS,
  PET_WINDOW_COMMAND_ID,
} from "@/lib/pet/command-ids"
import { CHAT_COPILOT_COMMAND_ID } from "@/lib/reply-copilot/screen/overlay-client"
import { CAPTURE_DESKTOP_REGION_COMMAND_ID } from "@/lib/chat/desktop-region-delivery"
import { useRegionPickerCapabilities } from "@/hooks/chat/use-region-picker-capabilities"
import { Button } from "@/components/ui/button"
import { DICTATION_SHORTCUT_ID } from "@/lib/shortcuts/ipc"
import { useShortcutStore } from "@/lib/shortcuts/registry"
import { formatKeybinding } from "@/lib/shortcuts/utils"
import type { Chord } from "@/lib/shortcuts/types"
import { useTrayStore } from "@/lib/tray/store"
import type { TrayMenuItem } from "@/lib/tray/types"
import { defaultSelectionChord, SELECTION_SHORTCUT_DEFAULTS } from "@/lib/selection/shortcuts"
import { useGlobalShortcutRecorder } from "./shortcuts/use-global-shortcut-recorder"

/**
 * Defaults shipped with the bootstrap shortcut registry — see
 * `src-tauri/src/shortcuts/registry.rs:seed_builtins`. Used by the "Reset"
 * button on each row and to render a sensible label when the Rust side
 * hasn't hydrated yet.
 */
const BUILT_IN_DEFAULTS: Array<{ id: string; chord: Chord; label: string }> = [
  { id: "tray.show", chord: "ctrl+shift+space", label: "Show / hide window" },
  { id: "tray.open-logs", chord: "ctrl+shift+l", label: "Open log panel" },
  { id: "tray.automation-kill", chord: "ctrl+alt+k", label: "Automation kill switch" },
]

/**
 * Ids with no built-in OS-level default (unlike `BUILT_IN_DEFAULTS`, Rust
 * never seeds these — see `seed_builtins`) — the row starts unbound ("Not
 * set") until the user records one. Except for native dictation, each
 * `id` must match a command registered in
 * `lib/plugin/commands/registry.ts` so the bound chord actually dispatches
 * somewhere. The pet's ids come from the same list `lib/pet/commands.ts`
 * registers from, and `PetMount` registers all of them on the main desktop
 * window: the window toggle, the card toggle, the figure's controls and do
 * not disturb.
 */
const OPTIONAL_SHORTCUT_IDS = [
  PET_WINDOW_COMMAND_ID,
  PET_CARD_COMMAND_ID,
  ...PET_WINDOW_ACTION_COMMAND_IDS,
  // Native only. A plugin command must never be able to start the microphone.
  DICTATION_SHORTCUT_ID,
  // Registered by `ChatCopilotInitializer` in the main desktop window.
  CHAT_COPILOT_COMMAND_ID,
  // Registered by `RegionCaptureInitializer` where the picker is supported;
  // the row hides elsewhere (Linux), so nothing offers an unbound command.
  CAPTURE_DESKTOP_REGION_COMMAND_ID,
] as const

export function ShortcutsSection() {
  const t = useTranslations("settings.shortcuts")
  const regionPicker = useRegionPickerCapabilities()
  const bindings = useShortcutStore((s) => s.bindings)
  const hydrated = useShortcutStore((s) => s.hydrated)
  const hydrate = useShortcutStore((s) => s.hydrate)
  const unbind = useShortcutStore((s) => s.unbind)
  const { recorder, start, cancel, save, bindChord } = useGlobalShortcutRecorder()
  const trayItems = useTrayStore((s) => s.items)

  useEffect(() => {
    if (hydrated) return
    void hydrate()
  }, [hydrated, hydrate])

  if (!isTauri()) {
    return (
      <div className="text-sm text-muted-foreground">
        {t("desktopOnly", {
          fallback: "Global shortcuts are only available in the desktop build.",
        })}
      </div>
    )
  }

  async function resetRow(id: string) {
    const chord = BUILT_IN_DEFAULTS.find((b) => b.id === id)?.chord ?? defaultSelectionChord(id)
    if (chord) await bindChord(id, chord)
    else await unbind(id)
  }

  // Surface user-pinned tray items that carry an accelerator as additional
  // rebindable rows. Items without an accelerator are still bindable via the
  // settings dialog later, but only appear here once they have one — keeps
  // the panel scoped to "things with a current chord".
  const trayShortcutRows: Array<{ id: string; label: string; chord: Chord | null }> = []
  for (const item of trayItems) {
    if (item.kind !== "action") continue
    const accel: string | undefined = (item as Extract<TrayMenuItem, { kind: "action" }>)
      .accelerator
    if (!accel) continue
    if (BUILT_IN_DEFAULTS.some((b) => b.id === item.id)) continue // already covered
    trayShortcutRows.push({
      id: item.id,
      label: item.label,
      chord: bindings[item.id] ?? accel,
    })
  }

  const optionalLabels: Record<(typeof OPTIONAL_SHORTCUT_IDS)[number], string> = {
    "pet.toggle-window": t("petToggleWindow", { fallback: "Toggle desktop pet" }),
    "pet.toggle-card": t("petToggleCard"),
    "pet.toggle-click-through": t("petToggleClickThrough", {
      fallback: "Pet: toggle click-through",
    }),
    "pet.toggle-dnd": t("petToggleDnd", { fallback: "Pet: toggle do not disturb" }),
    "pet.reset-position": t("petResetPosition", { fallback: "Pet: reset position" }),
    "pet.move-up": t("petMoveUp", { fallback: "Pet: move up" }),
    "pet.move-down": t("petMoveDown", { fallback: "Pet: move down" }),
    "pet.move-left": t("petMoveLeft", { fallback: "Pet: move left" }),
    "pet.move-right": t("petMoveRight", { fallback: "Pet: move right" }),
    [DICTATION_SHORTCUT_ID]: t("dictation.toggle"),
    "chat-copilot.capture": t("chatCopilotCapture"),
    "chat.captureDesktopRegion": t("chatCaptureDesktopRegion"),
  }
  const optionalShortcutRows: Array<{ id: string; label: string; chord: Chord | null }> =
    OPTIONAL_SHORTCUT_IDS.filter(
      (id) => id !== CAPTURE_DESKTOP_REGION_COMMAND_ID || regionPicker?.supported === true
    ).map((id) => ({
      id,
      label: optionalLabels[id],
      chord: bindings[id] ?? null,
    }))

  const rows: Array<{ id: string; label: string; chord: Chord | null; hasDefault: boolean }> = [
    ...BUILT_IN_DEFAULTS.map((def) => ({
      id: def.id,
      label: def.label,
      chord: bindings[def.id] ?? def.chord,
      hasDefault: true,
    })),
    ...SELECTION_SHORTCUT_DEFAULTS.map((def) => ({
      id: def.id,
      label: t(def.labelKey),
      chord: bindings[def.id] ?? def.chord,
      hasDefault: true,
    })),
    ...trayShortcutRows.map((row) => ({ ...row, hasDefault: false })),
    ...optionalShortcutRows.map((row) => ({ ...row, hasDefault: false })),
  ]

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <KeyboardIcon className="size-4" />
        <h2 className="text-base font-semibold">{t("title", { fallback: "Global shortcuts" })}</h2>
      </div>
      <p className="text-sm text-muted-foreground">
        {t("description", {
          fallback: "Rebind the global hot-keys. Recording captures the next key combo you press.",
        })}
      </p>

      <ul className="divide-y rounded-md border border-transparent bg-card shadow-(--card-shadow)">
        {rows.map((row) => {
          const isRecording = recorder?.id === row.id
          const chord = isRecording ? recorder?.chord : row.chord
          return (
            <li key={row.id} className="flex items-center justify-between gap-3 px-3 py-2">
              <div>
                <div className="text-sm font-medium">{row.label}</div>
                <div className="font-mono text-xs text-muted-foreground">
                  {chord
                    ? formatKeybinding(chord, undefined, "global")
                    : isRecording
                      ? t("pressKey", { fallback: "Press any key…" })
                      : t("notSet", { fallback: "Not set" })}
                </div>
                {isRecording && recorder?.conflict && recorder.conflict !== row.id && (
                  <div className="text-xs text-destructive">
                    {t("conflictWith", { fallback: "Conflicts with" })} {recorder.conflict}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                {isRecording ? (
                  <>
                    <Button size="sm" variant="secondary" onClick={cancel}>
                      {t("cancel", { fallback: "Cancel" })}
                    </Button>
                    <Button size="sm" onClick={() => void save()} disabled={!recorder?.chord}>
                      {t("save", { fallback: "Save" })}
                    </Button>
                  </>
                ) : (
                  <>
                    <Button size="sm" variant="outline" onClick={() => start(row.id)}>
                      {t("record", { fallback: "Record" })}
                    </Button>
                    {(row.hasDefault || row.chord) && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => resetRow(row.id)}
                        aria-label={
                          row.hasDefault
                            ? t("resetItem", { fallback: "Reset to default" })
                            : t("clear", { fallback: "Clear" })
                        }
                      >
                        <RotateCcwIcon className="size-4" />
                      </Button>
                    )}
                  </>
                )}
              </div>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
