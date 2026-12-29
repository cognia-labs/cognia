"use client"

import { useEffect } from "react"
import type { ChatSession } from "@cognia/agent-config-types"

import {
  useEnvironmentForecast,
  type EnvironmentForecastState,
} from "@/hooks/sandbox/use-environment-forecast"
import { useRunHostReach, type RunHostReach } from "@/hooks/sandbox/use-run-host-reach"
import { onSandboxPlacementReport } from "@/lib/sandbox/placement-report"
import { onRunEnvironmentOutcome } from "@/lib/sandbox/run-environment"
import type { EnvironmentForecast, RunForecast } from "@/lib/sandbox/run-forecast"
import { watchPlacements, type RunResult } from "@/lib/sandbox/run-result"
import { sshWorkspaceBindingOf } from "@/lib/terminal/ssh-workspace-binding"
import { useRuntimeRefForSession } from "@/stores/agent/agent-runtime-store"
import { useSessionStatus } from "@/stores/chat"

export type SessionForPlace = Pick<
  ChatSession,
  "id" | "projectId" | "hostBinding" | "executionContext"
>

export interface SessionRunPlace extends EnvironmentForecastState, RunHostReach {
  /** An external agent runs its turns, not the built-in one. */
  external: boolean
  /** What the next turn gets. Absent until the Host has said so. */
  expected?: RunForecast | RunResult
  /** What the last turn got. An external agent's Host reports it. */
  actual?: RunResult
}

/** Where a conversation's turns run: the forecast for the next, the report on the last. */
export function useSessionRunPlace(session: SessionForPlace): SessionRunPlace {
  // The Host the conversation runs on, which need not be the one in use now.
  const { origin, reach } = useRunHostReach(session.hostBinding?.origin)

  const runtime = useRuntimeRefForSession(session.id)
  const agentId =
    runtime.kind === "external"
      ? runtime.agentId
      : runtime.kind === "host"
        ? runtime.configId
        : undefined
  const { executionContext: context } = session
  const projectId = context?.projectId || session.projectId
  const forecast = useEnvironmentForecast(
    `${session.id}\0${agentId}`,
    reach !== "ok" || sshWorkspaceBindingOf(session)
      ? null
      : {
          ...(projectId && { projectId }),
          sessionId: session.id,
          ...(agentId && { agentId }),
          ...(context?.environment && { environment: context.environment }),
        },
    // Each turn is placed again when it starts.
    useSessionStatus(session.id)
  )

  const { refresh } = forecast
  useEffect(() => {
    if (!agentId) return
    const mine = (id: string) => {
      if (id === agentId || id.startsWith(`${agentId}:`)) refresh()
    }
    void watchPlacements().catch(() => undefined)
    const stops = [
      onRunEnvironmentOutcome(mine),
      onSandboxPlacementReport((report) => mine(report.agentId)),
    ]
    return () => stops.forEach((stop) => stop())
  }, [agentId, refresh])

  const { forecast: answer } = forecast
  const expected = answer && (agentId ? answer.next : builtinPlace(answer))
  return {
    ...forecast,
    origin,
    reach,
    external: agentId !== undefined,
    ...(expected && { expected }),
    ...(answer?.last && { actual: answer.last }),
  }
}

/**
 * The built-in agent's turn is a process of its Host. Only an always-on Host
 * puts its commands somewhere else: in a container, unless the workspace opted
 * out. No Host runs it in an environment that is disabled or gone.
 */
function builtinPlace({ host, next, tools }: EnvironmentForecast): RunForecast | RunResult {
  if (next.kind === "refused" && next.code === "environment_unavailable") return next
  return tools ?? { kind: host.alwaysOn ? "sandbox" : "off" }
}
