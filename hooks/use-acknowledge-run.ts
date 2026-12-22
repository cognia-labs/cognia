"use client"

/**
 * Mark finished work as seen while its own page shows it (ADR-0273 §8), so the
 * island, the tray panel and the pet's activity tray drop it however the
 * person got there. Pass null while the page shows nothing, or work that has
 * not finished; the end time makes a later finish of the same work news again.
 */

import { useEffect } from "react"

import { acknowledgeRuns } from "@/lib/db/run-acknowledgements"

export function useAcknowledgeRun(key: string | null, finishedAt: number | null | undefined): void {
  const done = key !== null && finishedAt != null
  useEffect(() => {
    if (!done) return
    void acknowledgeRuns([key]).catch((error) =>
      console.warn("finished work could not be marked as seen", error)
    )
  }, [done, key, finishedAt])
}
