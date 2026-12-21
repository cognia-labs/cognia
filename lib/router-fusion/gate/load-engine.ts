/**
 * The only way shared code reaches Router + Fusion (ADR-0188).
 *
 * Shared send, gateway and sidecar-facing modules may import `lib/router-fusion/
 * gate/*` statically and nothing else; everything behind the gate is loaded
 * here, dynamically, and only after `routerFusionGate(...)` said "on". A switch
 * that is off therefore loads no Router + Fusion code at all.
 *
 * A failed import is an infrastructure fault (`import_failed`), and it is not
 * cached: a chunk that failed to load once (a flaky dev server, an update being
 * installed) gets another chance on the next turn.
 */

import { RouterFusionInfrastructureError } from "./faults"

export type RouterFusionHost = typeof import("../host")

export function createSingleFlightHostLoader<T>(defaultImporter: () => Promise<T>): {
  load: (importer?: () => Promise<T>) => Promise<T>
  resetForTesting: () => void
} {
  let loading: Promise<T> | null = null
  return {
    load(importer: () => Promise<T> = defaultImporter): Promise<T> {
      if (!loading) {
        loading = importer().catch((error: unknown) => {
          loading = null
          throw new RouterFusionInfrastructureError(
            "import_failed",
            `Router + Fusion could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
            error
          )
        })
      }
      return loading
    },
    resetForTesting(): void {
      loading = null
    },
  }
}

const hostLoader = createSingleFlightHostLoader<RouterFusionHost>(() => import("../host"))

export function loadRouterFusionHost(
  importer?: () => Promise<RouterFusionHost>
): Promise<RouterFusionHost> {
  return hostLoader.load(importer)
}

export function __resetRouterFusionHostForTesting(): void {
  hostLoader.resetForTesting()
}
