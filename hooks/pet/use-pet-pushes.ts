"use client"

/**
 * Runs the pet's own messages (ADR-0273 §9) in the main window while the pet is
 * on: tells the engine when the person is there (this window's input, or the
 * pet card opening), when a scheduled task comes due and when the pet
 * conversation falls idle, and looks once a minute.
 */

import { useEffect } from "react"
import { petPushDeps } from "@/lib/pet/push/live"
import { createPetPushEngine, type PetPushDeps } from "@/lib/pet/push/engine"
import { listenTaskDue } from "@/lib/scheduler/daemon-bridge"
import { onPetCardVisibility } from "@/lib/tauri/pet-card-window"
import { useChatStore } from "@/stores/chat/chat-store"

const TICK_MS = 60_000
/** Input arrives far faster than anything here needs to know. */
const ACTIVITY_THROTTLE_MS = 5_000
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "focus"] as const

export function usePetPushes(deps: PetPushDeps = petPushDeps): void {
  useEffect(() => {
    const engine = createPetPushEngine(deps)
    let lastSeen = 0
    const onActivity = () => {
      const now = deps.now()
      if (now - lastSeen < ACTIVITY_THROTTLE_MS) return
      lastSeen = now
      engine.activity()
    }
    for (const name of ACTIVITY_EVENTS) {
      window.addEventListener(name, onActivity, { capture: true, passive: true })
    }
    const stopCard = onPetCardVisibility((open) => {
      if (open) onActivity()
    })

    let disposed = false
    let stopDue: (() => void) | null = null
    void listenTaskDue((event) => void engine.taskDue(event.taskId)).then(
      (stop) => {
        if (disposed) stop()
        else stopDue = stop
      },
      (error: unknown) => console.warn("the pet could not follow the schedule", error)
    )

    // A push that waited for the person's turn goes once that turn is over.
    const stopStore = useChatStore.subscribe((state, previous) => {
      const id = deps.conversationId()
      if (id === null || state.sessions[id]?.status === previous.sessions[id]?.status) return
      if (!deps.isBusy(id)) void engine.tick()
    })
    const timer = setInterval(() => void engine.tick(), TICK_MS)

    return () => {
      disposed = true
      clearInterval(timer)
      stopStore()
      stopDue?.()
      stopCard()
      for (const name of ACTIVITY_EVENTS) {
        window.removeEventListener(name, onActivity, { capture: true })
      }
    }
  }, [deps])
}
