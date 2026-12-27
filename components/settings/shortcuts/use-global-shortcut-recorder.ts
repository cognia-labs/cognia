"use client"

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"

import { useShortcutStore } from "@/lib/shortcuts/registry"
import type { Chord } from "@/lib/shortcuts/types"
import { normalizeKeyCombo, parseKeyEvent } from "@/lib/shortcuts/utils"

export interface GlobalShortcutRecorderState {
  id: string
  /** Null until a full key combination was pressed and checked. */
  chord: Chord | null
  /** The shortcut that already owns `chord`. */
  conflict: string | null
}

function heldOwner(
  { id, chord }: GlobalShortcutRecorderState,
  heldChords: Readonly<Record<string, Chord>> = {}
): string | null {
  if (!chord) return null
  const pressed = normalizeKeyCombo(chord)
  const owner = Object.entries(heldChords).find(
    ([ownerId, held]) => ownerId !== id && normalizeKeyCombo(held) === pressed
  )
  return owner?.[0] ?? null
}

/**
 * Record one system-wide shortcut at a time.
 *
 * `heldChords` are chords that are taken without being bound right now, such as
 * the selection toolbar's defaults while it is off.
 */
export function useGlobalShortcutRecorder(heldChords?: Readonly<Record<string, Chord>>) {
  const t = useTranslations("settings.shortcuts")
  const bind = useShortcutStore((state) => state.bind)
  const conflictFor = useShortcutStore((state) => state.conflictFor)
  const [recording, setRecording] = useState<GlobalShortcutRecorderState | null>(null)
  const recordingId = recording?.id
  const recorder = recording && {
    ...recording,
    conflict: recording.conflict ?? heldOwner(recording, heldChords),
  }

  useEffect(() => {
    if (!recordingId) return
    // Conflict checks cross IPC. Only the latest key for this recording may win.
    let sequence = 0
    const onKey = (event: KeyboardEvent) => {
      event.preventDefault()
      event.stopPropagation()
      if (["Control", "Alt", "Shift", "Meta"].includes(event.key)) return
      const chord = parseKeyEvent(event, "global")
      const request = ++sequence
      setRecording({ id: recordingId, chord: null, conflict: null })
      void conflictFor(chord, recordingId).then((conflict) => {
        if (request === sequence) setRecording({ id: recordingId, chord, conflict })
      })
    }
    window.addEventListener("keydown", onKey, true)
    return () => {
      sequence++
      window.removeEventListener("keydown", onKey, true)
    }
  }, [recordingId, conflictFor])

  /** Bind and report a refusal. Resolves to whether the chord is now bound. */
  const bindChord = async (id: string, chord: Chord): Promise<boolean> => {
    const result = await bind({ id, chord, scope: "global" })
    if (!result.ok) {
      toast.error(t("bindFailed", { fallback: "Failed to bind shortcut" }), {
        description: result.error,
      })
    }
    return result.ok
  }

  const save = async () => {
    if (!recorder?.chord) return
    if (recorder.conflict && recorder.conflict !== recorder.id) {
      toast.error(t("conflictBlocked", { fallback: "Chord already bound" }), {
        description: `${recorder.conflict} → ${recorder.chord}`,
      })
      return
    }
    if (await bindChord(recorder.id, recorder.chord)) setRecording(null)
  }

  return {
    recorder,
    start: (id: string) => setRecording({ id, chord: null, conflict: null }),
    cancel: () => setRecording(null),
    save,
    bindChord,
  }
}
