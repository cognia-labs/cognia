"use client"

import { useSyncExternalStore } from "react"

import { sessionHostLiveState, subscribeSessionHostTarget } from "@/lib/chat/session-host-binding"
import { captureTaskWorkspaceOrigin, sameTaskWorkspaceOrigin } from "@/lib/task-workspace/origin"
import type { TaskWorkspaceOrigin } from "@/lib/task-workspace/types"

export interface RunHostReach {
  origin: TaskWorkspaceOrigin
  /** `elsewhere`: this window works with another Host now. */
  reach: "ok" | "unreachable" | "elsewhere"
}

/** Whether the Host at `bound` can be asked now; without one, the Host in use. */
export function useRunHostReach(bound?: TaskWorkspaceOrigin): RunHostReach {
  const asked = bound && JSON.stringify(bound)
  const answer = useSyncExternalStore(
    subscribeSessionHostTarget,
    () => read(asked),
    () => read(asked)
  )
  return JSON.parse(answer) as RunHostReach
}

function read(bound: string | undefined): string {
  const active = captureTaskWorkspaceOrigin()
  const origin = bound ? (JSON.parse(bound) as TaskWorkspaceOrigin) : active
  const reach: RunHostReach["reach"] = !sameTaskWorkspaceOrigin(origin, active)
    ? "elsewhere"
    : origin.kind === "local" || sessionHostLiveState(origin).online
      ? "ok"
      : "unreachable"
  return JSON.stringify({ origin, reach })
}
