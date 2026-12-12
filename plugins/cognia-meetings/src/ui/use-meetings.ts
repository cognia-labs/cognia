"use client"

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useLiveQuery } from "@cognia/plugin-ui"
import {
  getActiveMeetingState,
  subscribeActiveMeetingState,
  type ActiveMeetingState,
} from "../active"
import type { BotConnectionSummary } from "../feishu-connection"
import type { MeetingRuntime } from "../runtime"
import type {
  MeetingArtifact,
  MeetingOperation,
  MeetingSession,
  ScheduledMeeting,
  TranscriptSegment,
} from "../types"

export function useActiveMeetingState(): ActiveMeetingState {
  return useSyncExternalStore(
    subscribeActiveMeetingState,
    getActiveMeetingState,
    getActiveMeetingState
  )
}

export function useMeetingSessions(runtime: MeetingRuntime | null): MeetingSession[] | undefined {
  return useLiveQuery(() => (runtime ? runtime.store.listSessions() : []), [runtime], undefined)
}

export function useMeetingSchedules(
  runtime: MeetingRuntime | null
): ScheduledMeeting[] | undefined {
  return useLiveQuery(() => (runtime ? runtime.listSchedules() : []), [runtime], undefined)
}

export function useMeetingSegments(
  runtime: MeetingRuntime | null,
  sessionId: string | undefined
): TranscriptSegment[] | undefined {
  return useLiveQuery(
    () => (runtime && sessionId ? runtime.listSegments(sessionId) : []),
    [runtime, sessionId],
    undefined
  )
}

export function useMeetingArtifacts(
  runtime: MeetingRuntime | null,
  sessionId: string | undefined
): MeetingArtifact[] | undefined {
  return useLiveQuery(
    () => (runtime && sessionId ? runtime.listArtifacts(sessionId) : []),
    [runtime, sessionId],
    undefined
  )
}

export function useMeetingOperations(
  runtime: MeetingRuntime | null,
  sessionId: string | undefined
): MeetingOperation[] | undefined {
  return useLiveQuery(
    () => (runtime && sessionId ? runtime.listOperations(sessionId) : []),
    [runtime, sessionId],
    undefined
  )
}

interface SettledBotConnections {
  runtime: MeetingRuntime
  connections: BotConnectionSummary[]
  error: string | null
}

function settleBotConnections(
  runtime: MeetingRuntime,
  attempt: Promise<BotConnectionSummary[]>
): Promise<(previous: SettledBotConnections | null) => SettledBotConnections> {
  return attempt.then(
    (connections) => () => ({ runtime, connections, error: null }),
    (err: unknown) => (previous) => ({
      runtime,
      // A failed read keeps what this runtime last listed.
      connections: previous?.runtime === runtime ? previous.connections : [],
      error: err instanceof Error ? err.message : String(err),
    })
  )
}

/**
 * The Feishu bot connections of the active runtime. The list is read when the
 * runtime changes and on `refresh()`; state only changes once a read settles,
 * and a read for a runtime that is no longer active is dropped.
 */
export function useFeishuBotConnections(runtime: MeetingRuntime | null) {
  const [settled, setSettled] = useState<SettledBotConnections | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const runtimeRef = useRef(runtime)
  useEffect(() => {
    runtimeRef.current = runtime
  }, [runtime])

  useEffect(() => {
    if (!runtime) return
    let alive = true
    void settleBotConnections(runtime, runtime.listBotConnections()).then((next) => {
      if (alive) setSettled(next)
    })
    return () => {
      alive = false
    }
  }, [runtime])

  const refresh = useCallback(async () => {
    if (!runtime) return
    setRefreshing(true)
    try {
      const next = await settleBotConnections(runtime, runtime.listBotConnections())
      if (runtimeRef.current === runtime) setSettled(next)
    } finally {
      setRefreshing(false)
    }
  }, [runtime])

  const current = runtime && settled?.runtime === runtime ? settled : null
  return {
    connections: current?.connections ?? [],
    loading: refreshing || (runtime !== null && current === null),
    error: refreshing ? null : (current?.error ?? null),
    refresh,
  }
}

/** Formats elapsed seconds as `MM:SS` or `HH:MM:SS` for live sessions. */
export function formatElapsedDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  const pad = (n: number) => String(n).padStart(2, "0")
  return hours > 0 ? `${hours}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`
}

export function useElapsedClock(startedAt: number | undefined, active: boolean): string | null {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active || !startedAt) return
    const timer = setInterval(() => setNow(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [active, startedAt])
  if (!startedAt) return null
  return formatElapsedDuration(now - startedAt)
}
