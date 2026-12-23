"use client"

// React surface for the cleanup helpers in `lib/storage/cleanup`. Wraps each
// helper with an `isRunning` flag so the dialog can disable buttons during
// long deletes.

import { useCallback, useState, useSyncExternalStore } from "react"
import { subscribeCleanupTarget } from "@/lib/storage/cleanup-target"
import {
  cleanupCategories,
  deepCleanup,
  previewCleanup,
  quickCleanup,
  getCleanupTargetKey,
} from "@/lib/storage"
import type { CleanupOptions, CleanupResult } from "@/lib/storage"

export interface UseStorageCleanupReturn {
  /** Render-safe routing identity; empty during prerender or when unknown. */
  targetKey: string
  cleanup: (opts?: CleanupOptions) => Promise<CleanupResult>
  preview: (opts?: CleanupOptions) => Promise<CleanupResult>
  quick: () => Promise<CleanupResult>
  deep: () => Promise<CleanupResult>
  isRunning: boolean
}

const getServerCleanupTargetKey = () => ""

export function useStorageCleanup(): UseStorageCleanupReturn {
  const targetKey = useSyncExternalStore(
    subscribeCleanupTarget,
    getCleanupTargetKey,
    getServerCleanupTargetKey
  )
  const [isRunning, setIsRunning] = useState(false)

  const wrap = useCallback(async <T>(fn: () => Promise<T>): Promise<T> => {
    setIsRunning(true)
    try {
      return await fn()
    } finally {
      setIsRunning(false)
    }
  }, [])

  const cleanup = useCallback(
    (opts?: CleanupOptions) => wrap(() => cleanupCategories(opts)),
    [wrap]
  )
  const preview = useCallback((opts?: CleanupOptions) => wrap(() => previewCleanup(opts)), [wrap])
  const quick = useCallback(() => wrap(() => quickCleanup()), [wrap])
  const deep = useCallback(() => wrap(() => deepCleanup()), [wrap])

  return {
    targetKey,
    cleanup,
    preview,
    quick,
    deep,
    isRunning,
  }
}
