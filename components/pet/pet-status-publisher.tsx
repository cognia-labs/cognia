"use client"

// Publishes the `pet.status` topic (`types/pet/topics.ts`, ADR-0250 §14,
// ADR-0273): whether the pet is on, whether its figure shows, and when do not
// disturb ends. The tray and the plugin API read the pet from it instead of
// importing the pet.
//
// Mounted by `ModuleEffectsHost` in every window, but it publishes only where
// the account database is open (the main desktop window, or the browser's
// single context): do not disturb lives in the `petState` row. Elsewhere the
// topic stays unset, which readers take as "the pet's publisher is not
// running here". It publishes again the moment do not disturb ends, without
// the ended stretch, so a subscriber hears the end too. When it unmounts the
// topic is withdrawn.

import { useEffect, useMemo, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
} from "@cognia/plugin-contract/types/pet/index"
import { getPetState } from "@/lib/db/pet"
import { usePetSettingsView } from "@/lib/pet/settings"
import { isTauri } from "@/lib/platform/detect"
import { getWindowRole } from "@/lib/platform/window-role"
import { clearTopic, publishTopic } from "@/lib/runtime/topics"
import type { PetStatusTopic } from "@/types/pet/topics"

export function PetStatusPublisher(): null {
  const settings = usePetSettingsView((s) => s)
  const ownsData = useMemo(() => {
    const role = getWindowRole()
    return role === "main" || role === "web"
  }, [])
  const dndUntil = useLiveQuery(
    async () => (ownsData ? (await getPetState()).dndUntil : null),
    [ownsData],
    null
  )
  // The stretch of do not disturb that has run out. The topic carries only a
  // running one, so a reader never compares the end with its own clock: when
  // the timer fires (at once for a row that ended while the app was closed)
  // the status is published again without it.
  const [endedUntil, setEndedUntil] = useState<number | null>(null)
  useEffect(() => {
    if (dndUntil === null) return
    const timer = setTimeout(() => setEndedUntil(dndUntil), Math.max(0, dndUntil - Date.now()))
    return () => clearTimeout(timer)
  }, [dndUntil])
  const runningUntil = dndUntil !== null && dndUntil !== endedUntil ? dndUntil : null

  const pet = settings?.petSettings ?? DEFAULT_PET_SETTINGS
  const enabled = pet.enabled
  const figureOpen = (pet.desktopPet ?? DEFAULT_PET_DESKTOP_OVERLAY).enabled
  const status = useMemo<PetStatusTopic>(
    () => ({ enabled, figureVisible: isTauri() && enabled && figureOpen, dndUntil: runningUntil }),
    [enabled, figureOpen, runningUntil]
  )

  const ready = ownsData && settings !== null && settings !== undefined
  useEffect(() => {
    if (ready) publishTopic("pet.status", status)
  }, [ready, status])

  useEffect(() => () => clearTopic("pet.status"), [])

  return null
}

export default PetStatusPublisher
