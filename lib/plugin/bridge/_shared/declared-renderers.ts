/**
 * The manifest half of the chat renderer registries, shared by
 * `message-renderer-bridge.ts` and `tool-renderer-bridge.ts`.
 *
 * Enabling a plugin claims its keys and imports nothing. The entry module is
 * imported when the first part it claims is drawn, once per declared renderer.
 */

import { createElement, lazy, Suspense, type ComponentType } from "react"

import { recordPluginPointDiagnostic } from "@/lib/plugin/contracts/diagnostics-store"
import { markPluginSynchronousRenderer } from "@/lib/plugin/core/invocation-identity"
import { loggers } from "@/lib/plugin/core/logger"
import type { DeclaredRegistration } from "@/lib/plugin/registries/owned-registry"

export type RendererEntryImporter = (entry: string) => Promise<Record<string, unknown>>

export interface DeclaredRendererError {
  pluginId: string
  /** The part type or tool name the entry claims, as the manifest has it. */
  key: string
  message: string
}

export interface DeclaredRendererResult {
  registered: number
  errors: DeclaredRendererError[]
}

interface RendererDef {
  entry: string
  export: string
}

export interface DeclaredRendererKind<Def extends RendererDef, Props extends object> {
  /** The capability, which names the contribution in logs and diagnostics. */
  capability: string
  /** The manifest field that says what the entry claims. */
  keyField: keyof Def & string
  /** Throw for a key that plugins may not claim. */
  assertClaimable?(key: string): void
  declare(
    pluginId: string,
    renderers: ReadonlyArray<{ key: string; component: ComponentType<Props> }>
  ): DeclaredRegistration[]
}

const Nothing = () => null

interface LazyRendererSource {
  load(): Promise<ComponentType<never>>
  isHeld(): boolean
  onFailure(error: unknown): void
}

function lazyRenderer<Props extends object>(source: LazyRendererSource): ComponentType<Props> {
  // `lazy` runs this once, for the first part that draws it, and keeps the
  // outcome. It never writes to the registry, so an import that settles after
  // the plugin was disabled brings nothing back.
  const Loaded = lazy(async () => {
    const nothing = { default: Nothing as ComponentType<Props> }
    if (!source.isHeld()) return nothing
    try {
      const component = await source.load()
      return source.isHeld() ? { default: component as ComponentType<Props> } : nothing
    } catch (error) {
      if (source.isHeld()) source.onFailure(error)
      return nothing
    }
  })
  return function PluginRenderer(props: Props) {
    return createElement(Suspense, { fallback: null }, createElement(Loaded, props))
  }
}

/**
 * Put the plugin's declared renderers in place of the ones from an earlier run.
 * An entry that cannot be claimed is reported and left out. One whose import
 * fails later is reported then and gives its key up, so the key falls back to
 * the next plugin that holds it or to the host's own rendering.
 */
export function declareRenderers<Def extends RendererDef, Props extends object>(
  kind: DeclaredRendererKind<Def, Props>,
  {
    pluginId,
    defs,
    resolveEntry,
    importer,
  }: {
    pluginId: string
    defs: readonly Def[]
    /** Place an entry in the plugin's directory. Throws for one that leaves it. */
    resolveEntry: (entry: string) => string
    importer: RendererEntryImporter
  }
): DeclaredRendererResult {
  const errors: DeclaredRendererError[] = []
  const report = (key: string, error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error)
    errors.push({ pluginId, key, message })
    recordPluginPointDiagnostic(pluginId, {
      code: "plugin.silent-failure",
      severity: "error",
      pointKind: "runtime",
      pointId: `${kind.capability}:${key}`,
      message: `The ${kind.capability} for "${key}" could not be loaded: ${message}`,
      hint: "Check the entry path and the named export in the manifest.",
    })
    loggers.manager.error(
      `[${kind.capability}-bridge] failed to load ${pluginId} renderer for "${key}"`,
      error
    )
  }

  const renderers: Array<{ key: string; component: ComponentType<Props> }> = []
  let registrations: DeclaredRegistration[] = []
  for (const def of defs) {
    let key = ""
    try {
      const raw = def[kind.keyField]
      key = typeof raw === "string" ? raw.trim() : ""
      if (!key) throw new Error(`the entry is missing a "${kind.keyField}"`)
      kind.assertClaimable?.(key)
      const claimed = key
      const entry = resolveEntry(def.entry)
      const index = renderers.length
      const component = lazyRenderer<Props>({
        load: async () => {
          const importedModule = await importer(entry)
          const exported = Object.hasOwn(importedModule, def.export)
            ? importedModule[def.export]
            : undefined
          return markPluginSynchronousRenderer(
            pluginId,
            exported as ComponentType<never>,
            `entry "${def.entry}" export "${def.export}"`
          )
        },
        isHeld: () => registrations[index]?.isHeld() ?? true,
        onFailure: (error) => {
          report(claimed, error)
          registrations[index]?.end()
        },
      })
      renderers.push({ key, component })
    } catch (error) {
      report(key, error)
    }
  }
  registrations = kind.declare(pluginId, renderers)
  return { registered: renderers.length, errors }
}
