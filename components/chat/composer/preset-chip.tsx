"use client"

/**
 * The system-prompt preset picker, on the composer's status line.
 *
 * It was built for the chat header (ADR-0127) and mounted there beside the
 * title. With the header projected into the shell's title bar that row is
 * chrome — window, navigation, launchers — and "which preset shapes this
 * session" is not chrome: it answers the same kind of question the model and
 * permission chips answer, so it lives with them under the input box.
 *
 * Owns the whole apply path the header used to: a conflict-free pick applies
 * in place (fill-empty) and records usage; a pick that would overwrite values
 * the session already holds opens the session settings sheet, which owns the
 * conflict-resolution dialog. Self-hides without presets.
 */

import { applyPresetExtras } from "@/hooks/chat/use-apply-preset"
import { useModeFeedback } from "@/hooks/chat/use-mode-feedback"
import { useMemo, useState } from "react"
import { ChatHeaderPresetPill } from "@/components/chat/chat-header-preset-pill"
import { useDeferredPanel } from "@/hooks/ui/use-deferred-panel"
import { usePresets, useRecordPresetUsage, useUpdateSession } from "@/lib/data-hooks/context"
import { useComposerEphemeralSkillIds } from "@/stores/chat/chat-store"
import { buildPresetApplicationPlan } from "@/lib/presets/apply-to-session"
import { loggers } from "@cognia/logging"
import type { ChatSession, SystemPromptPreset } from "@cognia/agent-config-types"

const loadSettingsSheet = () =>
  import("@/components/chat/session-settings-sheet").then((m) => m.SessionSettingsSheet)

interface Props {
  session: ChatSession
  disabled?: boolean
  /** Styling for the pill's trigger — the toolbar hands over its quiet chip. */
  className?: string
}

export function ComposerPresetChip({ session, disabled, className }: Props) {
  const { reportSync, saveFailed } = useModeFeedback()
  const presetsRaw = usePresets()
  const presets = useMemo(() => presetsRaw ?? [], [presetsRaw])
  const updateSession = useUpdateSession()
  const recordPresetUsage = useRecordPresetUsage()
  const sessionSkillIds = useComposerEphemeralSkillIds(session.id)
  const [settingsOpen, setSettingsOpen] = useState(false)

  const settingsSheet = useDeferredPanel(
    settingsOpen,
    loadSettingsSheet,
    { session, open: settingsOpen, onOpenChange: setSettingsOpen },
    () => setSettingsOpen(false)
  )

  const handleSelectPreset = (preset: SystemPromptPreset) => {
    const plan = buildPresetApplicationPlan(preset, session, "fill-empty", { sessionSkillIds })
    if (plan.conflicts.length > 0) {
      setSettingsOpen(true)
      return
    }
    void updateSession(session.id, { ...plan.sessionPatch, activePresetId: preset.id })
      .then(() => applyPresetExtras(session.id, plan.extended))
      .then((sync) => {
        void reportSync(sync)
        void recordPresetUsage(preset.id).catch((err) =>
          loggers.chat.warn("recordPresetUsage failed", { presetId: preset.id, err: String(err) })
        )
      })
      .catch((err: unknown) => {
        saveFailed()
        loggers.chat.error("preset chip apply failed", err, {
          sessionId: session.id,
          presetId: preset.id,
        })
      })
  }

  if (presets.length === 0) return null

  return (
    <>
      <ChatHeaderPresetPill
        session={session}
        presets={presets}
        onSelectPreset={handleSelectPreset}
        onOpen={() => {
          void loadSettingsSheet().catch(() => undefined)
        }}
        disabled={disabled}
        triggerClassName={className}
        align="start"
      />
      {settingsSheet}
    </>
  )
}
