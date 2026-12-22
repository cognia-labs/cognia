"use client"

/**
 * The runs kept across a restart that the island projection lists
 * (`lib/island/work.ts`), followed live in the main desktop window, as one
 * stable JSON string: the tables behind it change far more often than the
 * answer does.
 */

import { useEffect } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { startRunAcknowledgements } from "@/lib/db/run-acknowledgements"
import { loadIslandWork } from "@/lib/island/work"
import { isTauri } from "@/lib/tauri"

const NO_WORK = "[]"

export function useIslandWorkKey(): string {
  useEffect(() => {
    if (!isTauri()) return
    void startRunAcknowledgements().catch((error) =>
      console.warn("finished work could not be tracked", error)
    )
  }, [])
  return useLiveQuery(
    async () => {
      if (!isTauri()) return NO_WORK
      try {
        return JSON.stringify(await loadIslandWork())
      } catch (error) {
        console.warn("finished work could not be read", error)
        return NO_WORK
      }
    },
    [],
    NO_WORK
  )
}
