/**
 * The view that `<PersistentProcessView>` of `@cognia/plugin-ui` shows in a
 * plugin. It is a component of the app, and the plugin runtime does not import
 * the app's components, so the app hands it over.
 */

import type { ComponentType } from "react"
import type { PersistentProcessViewProps } from "@cognia/plugin-ui"

type LoadedView = { default: ComponentType<PersistentProcessViewProps> }

let load: (() => Promise<LoadedView>) | undefined

export function provideProcessView(loader: () => Promise<LoadedView>): void {
  load = loader
}

/** For `React.lazy`. Draws nothing in a window that has no such view. */
export async function loadProcessView(): Promise<LoadedView> {
  return load ? load() : { default: () => null }
}
