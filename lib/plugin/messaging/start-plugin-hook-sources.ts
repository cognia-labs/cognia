/**
 * Shared plugin hook source aggregator for both the desktop initializer and
 * the headless Brain `plugin-runtime`.
 *
 * Kept out of `lib/headless/runtimes/plugin-runtime.ts` so registering the
 * headless runtime roster does not eagerly import `stores/chat`, `react`, or
 * plugin messaging hooks before `plugin-runtime` actually starts.
 */

import { installExternalAgentConfigHookSource } from "./external-agent-config-hook-source"
import { installGlanceVisibilityHookSource } from "./glance-visibility-hook-source"
import { installChatLifecycleHookSource } from "./chat-lifecycle-hook-source"
import { installStreamHookSource } from "./stream-hook-source"
import { installWorkflowRegistryHookSource } from "./workflow-registry-hook-source"

/**
 * Plugin hooks follow the runtime, including Python plugins on a brain.
 * Glance still reports the initial invisible state when no surface exists;
 * installing its hook does not advertise headless glance snapshot support.
 */
export function startPluginHookSources(): () => void {
  const stops: Array<() => void> = []
  const stop = () => {
    let firstError: unknown
    for (const dispose of stops.splice(0).reverse()) {
      try {
        dispose()
      } catch (error) {
        firstError ??= error
      }
    }
    if (firstError) throw firstError
  }
  try {
    stops.push(installExternalAgentConfigHookSource())
    stops.push(installGlanceVisibilityHookSource())
    stops.push(installWorkflowRegistryHookSource())
    stops.push(installChatLifecycleHookSource())
    stops.push(installStreamHookSource())
  } catch (error) {
    try {
      stop()
    } catch {
      /* Preserve the installation error. */
    }
    throw error
  }
  return stop
}
