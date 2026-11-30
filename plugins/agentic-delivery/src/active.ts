/**
 * The context of the current activation, for what receives none: the Bot
 * handler export, the rail view (`PluginViewProps` carries only ids) and the
 * issue slot contributions. Set in `activate`, cleared in `deactivate`, and
 * observable so a view mounted before activation finishes renders once it does.
 */
import type { PluginContext } from "@cognia/plugin-sdk"

let active: PluginContext | null = null
const listeners = new Set<() => void>()

export function setActiveContext(context: PluginContext | null): void {
  active = context
  for (const listener of listeners) listener()
}

export function getActiveContext(): PluginContext | null {
  return active
}

export function subscribeActiveContext(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
