// Main-window hook that turns the controller's "became unwell" store signal into
// a gentle Notification Center entry. Lives in React (not the controller) so it
// has the i18n context; the controller stays i18n-free. Fires at most once per
// episode (the signal's `at` changes per transition; recovery resets it).
// While the pet is focusing (ADR-0058 D18) the notice waits for focus to end,
// and is dropped then if the pet has already recovered.

"use client"

import { useEffect, useRef } from "react"
import { useTranslations } from "next-intl"
import { usePetFocus } from "@/hooks/pet/use-pet-focus"
import { usePetSettingsView } from "@/lib/pet/settings"
import { usePetStore } from "@/stores/pet/pet-store"
import { notifyBecameUnwell } from "@/lib/pet/care/notify-care"

/**
 * Watch the transient care-alert signal and post the gentle "your pet isn't
 * feeling great" notification. Gated by `enabled` (main window only) and the
 * `careAlerts` setting (default on).
 */
export function usePetCareAlert(enabled: boolean): void {
  const t = useTranslations("pet")
  const careAlertsSetting = usePetSettingsView((s) => s?.petSettings?.careAlerts)
  const careAlert = usePetStore((s) => s.careAlert)
  const setCareAlert = usePetStore((s) => s.setCareAlert)
  const handledAtRef = useRef<number | null>(null)
  // This window's profile copy (published by the main runtime): focus state
  // and, for a held notice, whether the pet is still unwell.
  const profile = usePetStore((s) => s.profileSnapshot?.profile)
  const { focusing } = usePetFocus(profile)
  const condition = profile?.care?.condition
  const heldAtRef = useRef<number | null>(null)

  useEffect(() => {
    if (!enabled || !careAlert) return
    if (handledAtRef.current === careAlert.at) return
    if (focusing) {
      heldAtRef.current = careAlert.at
      return
    }
    handledAtRef.current = careAlert.at
    const wasHeld = heldAtRef.current === careAlert.at
    heldAtRef.current = null

    // Alerts muted, or a held notice the pet has since recovered from: drain
    // the signal without notifying. (Only a held notice reads the condition: a
    // fresh one can arrive a render before the profile copy that caused it.)
    if (careAlertsSetting === false || (wasHeld && condition !== "unwell")) {
      setCareAlert(null)
      return
    }

    const name = careAlert.petName
    void notifyBecameUnwell({
      title: t("care.unwell.title"),
      body: name ? t("care.unwell.body", { name }) : t("care.unwell.bodyNoName"),
    }).finally(() => setCareAlert(null))
  }, [enabled, careAlert, careAlertsSetting, focusing, condition, setCareAlert, t])
}
