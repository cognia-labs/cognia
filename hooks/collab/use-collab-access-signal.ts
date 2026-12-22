"use client"

/**
 * Re-read a page that asks the collaboration server directly when somebody's
 * access changes (ADR-0206).
 *
 * The mirror wakes its own readers. A page of people, seats, access requests or
 * team workspaces is not in the mirror, so the change feed tells it here. A
 * burst (a directory sync, an offboarding) becomes one call with everything
 * that happened in it.
 */

import { useEffect, useRef } from "react"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { subscribeCollabAccessSignals, type CollabAccessSignal } from "@/lib/collab/feed"
import { subscribeCollabScopeChanged } from "@/lib/collab/scope-events"

export const ACCESS_SIGNAL_COALESCE_MS = 300

export function useCollabAccessSignal(
  onSignals: (signals: readonly CollabAccessSignal[]) => void,
  enabled = true
): void {
  const handler = useRef(onSignals)
  useEffect(() => {
    handler.current = onSignals
  })
  useEffect(() => {
    if (!enabled) return
    let batch: CollabAccessSignal[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    const forget = () => {
      clearTimeout(timer)
      timer = undefined
      batch = []
    }
    const listen = () =>
      subscribeCollabAccessSignals(getActiveAccountId(), (signal) => {
        batch.push(signal)
        timer ??= setTimeout(() => {
          const signals = batch
          forget()
          handler.current(signals)
        }, ACCESS_SIGNAL_COALESCE_MS)
      })
    let stop = listen()
    // Another profile or organization: its own feed, and nothing owed from the last.
    const unsubscribe = subscribeCollabScopeChanged(() => {
      stop()
      forget()
      stop = listen()
    })
    return () => {
      unsubscribe()
      stop()
      forget()
    }
  }, [enabled])
}
