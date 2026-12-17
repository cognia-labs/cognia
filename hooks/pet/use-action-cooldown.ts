// The action buttons' view of the interaction cooldown.
//
// This used to BE the cooldown: it kept "ready at" deadlines in the per-window
// pet store, which meant the gate reset on every reload and the main window,
// the overlay and the popup each enforced their own. Anything that did not go
// through a button (a hotkey, the tray, the overlay's body-tap, a plugin) was
// not gated at all.
//
// The deadline now lives on the persisted profile row and the controller
// enforces it. Only the main window can open the account database. As in
// usePet, the secondary windows follow its projected profile over the bridge.

"use client"

import { useLiveQuery } from "dexie-react-hooks"
import { useEffect, useMemo, useReducer } from "react"
import { getDb } from "@/lib/db/schema"
import { normalizeInteractionGate, remainingCooldownMs } from "@/lib/pet/interaction/gate"
import { getWindowRole } from "@/lib/platform/window-role"
import { usePetStore } from "@/stores/pet/pet-store"

export interface ActionCooldown {
  /** Remaining cooldown for `kind` in ms (0 = ready). */
  remaining: (kind: string) => number
}

export function useActionCooldown(): ActionCooldown {
  const role = getWindowRole()
  const secondary = role === "popup" || role === "overlay"
  const snapshotGate = usePetStore((s) =>
    secondary ? s.profileSnapshot?.profile.interactionGate : undefined
  )
  const profile = useLiveQuery(
    () => (secondary ? undefined : getDb().petProfile.get("global")),
    [secondary]
  )
  const source = secondary ? snapshotGate : profile?.interactionGate
  const gate = useMemo(() => normalizeInteractionGate(source), [source])
  const [, tick] = useReducer((value: number) => value + 1, 0)

  useEffect(() => {
    const kinds = Object.keys(gate.lastAtByKind)
    const active = () => kinds.some((kind) => remainingCooldownMs(gate, kind, Date.now()) > 0)
    if (!active()) return
    const id = setInterval(() => {
      tick()
      if (!active()) clearInterval(id)
    }, 250)
    return () => clearInterval(id)
  }, [gate])

  return {
    // A snapshot can arrive long after the previous countdown stopped.
    remaining: (kind) => remainingCooldownMs(gate, kind, Date.now()),
  }
}
