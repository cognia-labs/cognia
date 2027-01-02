"use client"

import { useCallback, useEffect } from "react"
import { usePetStore } from "@/stores/pet/pet-store"
import type { PetFacing, PetOneShot, PetVisualState } from "@cognia/plugin-contract/types/pet/index"

export interface PetAnimationState {
  state: PetVisualState
  walking?: PetFacing
  oneShot: PetOneShot | null
  onActionEnd: () => void
}

export interface UsePetAnimationStateOptions {
  suspended?: boolean
  speaking?: boolean
}

export function usePetAnimationState(
  state: PetVisualState,
  reducedMotion = false,
  { suspended = false, speaking = false }: UsePetAnimationStateOptions = {}
): PetAnimationState {
  const active = usePetStore((s) => s.oneShotQueue[0])
  const blocked =
    reducedMotion ||
    suspended ||
    state === "error" ||
    state === "waiting" ||
    (active?.source === "unread" && (state !== "idle" || speaking))
  const onActionEnd = useCallback(() => {
    if (active) usePetStore.getState().dequeueOneShot(active)
  }, [active])
  useEffect(() => {
    if (active && blocked) usePetStore.getState().clearOneShots()
  }, [active, blocked])
  const name = blocked ? null : (active?.name ?? null)
  if (name === "runLeft" || name === "runRight")
    return { state, oneShot: null, walking: name === "runLeft" ? "left" : "right", onActionEnd }
  return { state, oneShot: name, onActionEnd }
}
