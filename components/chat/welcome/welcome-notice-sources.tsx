"use client"

/**
 * The notice sources modules contribute (ADR-0270 amendment A1, ADR-0250 §14).
 *
 * A module lists its sources in its UI manifest's `welcomeNotices`. The
 * welcome mounts them while it is on screen: each loads lazily, behind its own
 * `ModuleBoundary`, inside the scope that gives it the id
 * (`<module>:<id>`) and the priority its manifest declared, and reports
 * through `useWelcomeNotice`. An `experimental` module mounts nothing
 * (`activeUiModules`).
 */

import { lazy, memo, Suspense, useMemo, type ComponentType, type LazyExoticComponent } from "react"

import { ModuleBoundary } from "@/components/modules/module-boundary"
import { activeUiModules } from "@/components/modules/registry"
import { WelcomeNoticeSourceScope } from "@/hooks/chat/use-welcome-notice"
import type { UiModuleManifest } from "@/lib/modules/manifest-types"

export interface ModuleWelcomeNoticeEntry {
  /** `<module>:<id>`, the source's id in the queue. */
  key: string
  module: string
  priority: number
  Component: LazyExoticComponent<ComponentType>
}

type NoticeLoader = () => Promise<{ default: ComponentType }>
let components = new WeakMap<NoticeLoader, LazyExoticComponent<ComponentType>>()

/** The active modules' notice sources, in module id order and then manifest order. */
export function moduleWelcomeNoticeEntries(
  modules: readonly UiModuleManifest[] = activeUiModules()
): ModuleWelcomeNoticeEntry[] {
  return [...modules]
    .sort((a, b) => a.id.localeCompare(b.id))
    .flatMap((manifest) =>
      (manifest.welcomeNotices ?? []).map((source) => {
        const key = `${manifest.id}:${source.id}`
        let Component = components.get(source.load)
        if (!Component) {
          Component = lazy(source.load)
          components.set(source.load, Component)
        }
        return { key, module: manifest.id, priority: source.priority, Component }
      })
    )
}

const ScopedWelcomeNoticeSource = memo(function ScopedWelcomeNoticeSource({
  id,
  module,
  priority,
  Component,
}: {
  id: string
  module: string
  priority: number
  Component: LazyExoticComponent<ComponentType>
}) {
  const scope = useMemo(() => ({ id, priority }), [id, priority])
  return (
    <ModuleBoundary module={module} part={`welcome-notice:${id}`}>
      <WelcomeNoticeSourceScope.Provider value={scope}>
        <Suspense fallback={null}>
          <Component />
        </Suspense>
      </WelcomeNoticeSourceScope.Provider>
    </ModuleBoundary>
  )
})

export interface ModuleWelcomeNoticeSourcesProps {
  /** Test seam: the manifests to read instead of the active registry. */
  modules?: readonly UiModuleManifest[]
}

export const ModuleWelcomeNoticeSources = memo(function ModuleWelcomeNoticeSources({
  modules,
}: ModuleWelcomeNoticeSourcesProps) {
  const entries = useMemo(() => moduleWelcomeNoticeEntries(modules), [modules])
  return (
    <>
      {entries.map(({ key, module, priority, Component }) => (
        <ScopedWelcomeNoticeSource
          key={key}
          id={key}
          module={module}
          priority={priority}
          Component={Component}
        />
      ))}
    </>
  )
})

/** Test seam: forget the loaded components. */
export function __resetModuleWelcomeNoticesForTests(): void {
  components = new WeakMap()
}
