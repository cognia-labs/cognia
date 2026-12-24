"use client"

/**
 * Runs the pet's own messages (ADR-0273 §9) in the main window while the pet is
 * on: tells the engine when the person is there (this window's input, or the
 * pet card opening), when the scheduler begins a task's planned run and when
 * the pet conversation falls idle, and looks once a minute.
 */

import { useEffect, useEffectEvent } from "react"
import { petPushDeps } from "@/lib/pet/push/live"
import { createPetPushEngine, type PetPushDeps } from "@/lib/pet/push/engine"
import { onPetCardVisibility } from "@/lib/tauri/pet-card-window"
import { useChatStore } from "@/stores/chat/chat-store"

const TICK_MS = 60_000
/** Input arrives far faster than anything here needs to know. */
const ACTIVITY_THROTTLE_MS = 5_000
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "focus"] as const

/** `waiting` names the work that needs the person, for the morning greeting. */
export function usePetPushes(waiting: readonly string[], deps: PetPushDeps = petPushDeps): void {
  const readWaiting = useEffectEvent(() => waiting)
  useEffect(() => {
    const engine = createPetPushEngine({
      ...deps,
      agenda: async () => ({ ...(await deps.agenda()), waiting: readWaiting() }),
    })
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

    // The scheduler's own record of a run it began, not the alarm behind it: an
    // alarm also ends an event task, and a run made up for at start has none.
    let disposed = false
    let stopRuns: (() => void) | null = null
    void import("@/lib/scheduler/task-scheduler").then(
      ({ subscribeToTaskExecutions }) => {
        if (disposed) return
        stopRuns = subscribeToTaskExecutions(({ execution }) => {
          const { taskId, status, triggerSource } = execution
          if (status !== "running") return
          if (triggerSource === "schedule") void engine.taskDue(taskId)
          else if (triggerSource === "catch-up") void engine.taskDue(taskId, { catchUp: true })
        })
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
      engine.stop()
      clearInterval(timer)
      stopStore()
      stopRuns?.()
      stopCard()
      for (const name of ACTIVITY_EVENTS) {
        window.removeEventListener(name, onActivity, { capture: true })
      }
    }
  }, [deps])
}
