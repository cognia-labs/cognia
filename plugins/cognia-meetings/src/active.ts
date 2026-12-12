import type { PluginContext } from "@cognia/plugin-sdk"
import type { MeetingRuntime } from "./runtime"

export interface ActiveMeetingState {
  context: PluginContext | null
  runtime: MeetingRuntime | null
}

let state: ActiveMeetingState = { context: null, runtime: null }
const listeners = new Set<() => void>()

export function setActiveMeetingState(
  context: PluginContext | null,
  runtime: MeetingRuntime | null
): void {
  state = { context, runtime }
  for (const listener of listeners) listener()
}

export function getActiveMeetingState(): ActiveMeetingState {
  return state
}

export function subscribeActiveMeetingState(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
