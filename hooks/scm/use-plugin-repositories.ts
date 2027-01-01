"use client"

/** The repositories plugins bring along, kept up to date while this is mounted. */

import { useCallback, useState, useSyncExternalStore } from "react"
import { createPluginRepositoryWatch, type PluginRepositoriesState } from "@/lib/scm/provider-watch"

export interface PluginRepositories extends PluginRepositoriesState {
  /** Look at one repository again, or at everything. */
  refresh: (key?: string) => Promise<void>
}

export function usePluginRepositories(): PluginRepositories {
  const [watch] = useState(createPluginRepositoryWatch)
  const state = useSyncExternalStore(watch.subscribe, watch.getState, watch.getState)
  const refresh = useCallback((key?: string) => watch.refresh(key), [watch])
  return { ...state, refresh }
}
