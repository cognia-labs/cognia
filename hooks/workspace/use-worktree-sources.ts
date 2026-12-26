"use client"

/**
 * Which other tools know the worktrees of a list (ADR-0279). The Host compares
 * real paths, so a badge means the same folder and not just the same name.
 */

import { useLocale } from "next-intl"
import { useEffect, useMemo, useState } from "react"

import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { deviceLacksCapability } from "@/lib/platform/host-feature-manifest"
import { readWorktreeSources, type DiscoveryHostRef } from "@/lib/plugin/discovery/client"
import { hostOffersDiscovery } from "@/lib/plugin/discovery/host-support"
import { DISCOVERY_READ_COMMAND, MAX_WORKTREE_PATHS } from "@/lib/plugin/discovery/protocol"
import { PAIRED_HOST_REF_PREFIX } from "@/lib/remote-host/target-transport"
import { hostAdvertisesOperation } from "@/lib/runtime/operation-availability"
import { isTauri } from "@/lib/tauri"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

/** The Host that Cognia works on now, when it can answer. */
function useActiveDiscoveryHost(): DiscoveryHostRef | undefined {
  const stored = useRemoteHostStore((state) =>
    state.activeHostId ? state.hosts.find(({ id }) => id === state.activeHostId) : undefined
  )
  const snapshot = useRuntimeSnapshot()
  if (stored) return hostOffersDiscovery(stored.featureManifest) ? stored.id : undefined
  if (snapshot.target?.kind === "companion") {
    return hostAdvertisesOperation(snapshot, DISCOVERY_READ_COMMAND) &&
      !deviceLacksCapability(snapshot.host?.grants, "process.spawn")
      ? `${PAIRED_HOST_REF_PREFIX}${snapshot.target.id}`
      : undefined
  }
  return isTauri() ? null : undefined
}

const NONE: ReadonlyMap<string, string[]> = new Map()

/** The names of the tools by path. Empty until, and unless, the Host answers. */
export function useWorktreeSources(paths: readonly string[] | null): ReadonlyMap<string, string[]> {
  const host = useActiveDiscoveryHost()
  const locale = useLocale()
  // The list makes a new array for each render of the same rows.
  const key = useMemo(
    () => (paths?.length ? JSON.stringify(paths.slice(0, MAX_WORKTREE_PATHS)) : null),
    [paths]
  )
  const [found, setFound] = useState<{ key: string; labels: ReadonlyMap<string, string[]> }>()

  useEffect(() => {
    if (host === undefined || key === null) return
    const page = new AbortController()
    readWorktreeSources(host, JSON.parse(key) as string[], locale, page.signal).then(
      (labels) => !page.signal.aborted && setFound({ key, labels }),
      // A badge that is missing takes nothing away from the list.
      () => undefined
    )
    return () => page.abort()
  }, [host, key, locale])

  return host !== undefined && found?.key === key ? found.labels : NONE
}
