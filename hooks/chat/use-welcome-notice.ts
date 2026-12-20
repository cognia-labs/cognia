"use client"

/**
 * Reporting to and reading from the welcome's notice queue (ADR-0270,
 * amendment A1).
 *
 * A source is a component that renders nothing. A built-in source names its
 * own id and priority (`useReportWelcomeNotice`); a module's source, mounted
 * by the welcome from its UI manifest (`welcomeNotices`), gets them from the
 * scope the welcome wraps it in and calls `useWelcomeNotice`. Either way the
 * report is withdrawn when the source unmounts.
 *
 * Memoize the notice you report: a new object on every render replaces the
 * queue entry on every render.
 */

import { createContext, useContext, useEffect, useId, useMemo } from "react"

import {
  pickWelcomeNotice,
  type WelcomeNotice,
  type WelcomeNoticeAction,
  type WelcomeNoticeChoice,
  type WelcomeNoticeEntry,
  type WelcomeNoticeSourceKey,
} from "@/lib/chat/welcome-notice"
import { useWelcomeNoticeStore } from "@/stores/chat/welcome-notice-store"

export type {
  WelcomeNotice,
  WelcomeNoticeAction,
  WelcomeNoticeChoice,
  WelcomeNoticeEntry,
  WelcomeNoticeSourceKey,
}

/** A built-in source's report, under its own id and priority. */
export function useReportWelcomeNotice(
  source: WelcomeNoticeSourceKey,
  notice: WelcomeNotice | null
): void {
  const report = useWelcomeNoticeStore((s) => s.report)
  const instance = useId()
  const { id, priority } = source
  useEffect(() => {
    report({ id, priority }, instance, notice)
  }, [report, id, priority, instance, notice])
  useEffect(() => () => report({ id, priority }, instance, null), [report, id, priority, instance])
}

/** The id and priority the welcome gives a module's notice source. */
export const WelcomeNoticeSourceScope = createContext<WelcomeNoticeSourceKey | null>(null)

/**
 * A module source's report. Must render inside the welcome's
 * `WelcomeNoticeSourceScope`, which is how the source gets the id and the
 * priority its manifest declared.
 */
export function useWelcomeNotice(notice: WelcomeNotice | null): void {
  const scope = useContext(WelcomeNoticeSourceScope)
  if (!scope) {
    throw new Error("useWelcomeNotice must run inside a welcome notice source scope")
  }
  useReportWelcomeNotice(scope, notice)
}

/**
 * The notice a welcome draws right now, or `null`: the queue's, weighed by
 * priority against one the pane computes for its own route (the quota notice,
 * whose answer differs between the home welcome and an empty conversation).
 */
export function useCurrentWelcomeNotice(
  local: WelcomeNoticeEntry | null = null
): WelcomeNotice | null {
  const entries = useWelcomeNoticeStore((s) => s.entries)
  const queued = useMemo(() => pickWelcomeNotice(Object.values(entries)), [entries])
  if (!local) return queued?.notice ?? null
  return pickWelcomeNotice(queued ? [queued, local] : [local])?.notice ?? null
}
