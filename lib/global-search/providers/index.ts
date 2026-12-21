/**
 * Built-in provider roster (ADR-0129). `registerBuiltinGlobalSearchProviders`
 * (re)registers every built-in by id — idempotent, so the dialog can call it
 * on mount and a plugin host earlier — and returns the ids it owns.
 *
 * Feature modules contribute theirs from their manifests instead of this list
 * (ADR-0250 §14); `./module-providers.ts` loads and registers them, and both
 * callers run it beside this one.
 */

import { registerGlobalSearchProvider } from "../registry"
import type { GlobalSearchProvider } from "../types"
import { actionsProvider } from "./actions"
import { filesArtifactsProvider, filesCanvasProvider, filesItemsProvider } from "./files"
import {
  headlessBuiltinGlobalSearchProviders,
  type HeadlessBuiltinProviderOptions,
} from "./headless"
import { pluginActionsProvider, workbenchPanelsProvider } from "./host"
import { navigationProvider } from "./navigation"
import { settingsProvider } from "./settings"

export type BuiltinProviderOptions = HeadlessBuiltinProviderOptions

/**
 * Every built-in provider, composing the single-source headless entity roster
 * with the shell/UI-only providers (`actions`, `navigation`, `settings`,
 * `host`, and `files`).
 */
export function builtinGlobalSearchProviders(
  options: BuiltinProviderOptions = {}
): GlobalSearchProvider[] {
  return [
    ...headlessBuiltinGlobalSearchProviders(options),
    // Shell/UI-only providers: omitted from headless contexts because they carry
    // callback actions, UI-only components, or `lucide-react` icon imports.
    actionsProvider,
    navigationProvider,
    settingsProvider,
    workbenchPanelsProvider,
    pluginActionsProvider,
    // Files (ADR-0200). Empty on the phone shell, which Files does not serve.
    filesArtifactsProvider,
    filesCanvasProvider,
    filesItemsProvider,
  ]
}

/** Register (or refresh) the built-ins. Returns their ids. */
export function registerBuiltinGlobalSearchProviders(
  options: BuiltinProviderOptions = {}
): string[] {
  const providers = builtinGlobalSearchProviders(options)
  for (const provider of providers) registerGlobalSearchProvider(provider)
  return providers.map((p) => p.id)
}
