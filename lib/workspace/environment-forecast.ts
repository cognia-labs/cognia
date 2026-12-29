/**
 * Asking the Host that runs a workspace's work what the next run there would
 * do (ADR-0281 §8): this one, or the one this device works with. Its answer
 * never comes from this device's own idea of that Host.
 */

import type { ChatSession } from "@cognia/agent-config-types"

import { resolveEffectiveCwdForSession } from "@/lib/chat/session-effective-cwd"
import { getDb } from "@/lib/db/schema"
import { knownHostRoots } from "@/lib/remote-host/code-supply/host-project-source"
import { defaultRunEnvironmentSources, runEnvironmentOutcome } from "@/lib/sandbox/run-environment"
import { forecastRun, type EnvironmentForecast, type SetupStatus } from "@/lib/sandbox/run-forecast"
import { runResult, sandboxInstances, type RunResult } from "@/lib/sandbox/run-result"
import { resolveSessionWorkspaceRoot } from "@/lib/task-workspace/session-execution-context"
import { transport } from "@/lib/tauri/transport-instance"
import { getActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import { drivenHostEnvironments } from "@/lib/workspace/environment-source"
import { isPairedWorkspaceClient } from "@/lib/workspace/project-writes"
import { chooseEnvironment, usableEnvironment } from "@/lib/project-environment/environment-choice"
import { listEnvironmentRuns, storedWorkspaceEnvironments } from "@/lib/db/project-environments"
import { currentEnvironmentHostKey } from "@/lib/project-environment/host-route"
import { latestSetupRun } from "@/lib/project-environment/setup-reuse"
import { primaryRootOf } from "@/lib/workspace/roots"
import type { RunPlaceInput } from "@/lib/project-environment/runtime-selection"
import type {
  EnvironmentChoice,
  ProjectEnvironmentRun,
} from "@cognia/plugin-contract/types/project-environment"

export interface EnvironmentForecastRequest {
  /** Absent for a conversation that works in no workspace. */
  projectId?: string
  /** The conversation, for the folder it works in. */
  sessionId?: string
  /** The conversation's external agent, to add what its last run got. */
  agentId?: string
  /** Absent: the workspace's default. */
  environment?: EnvironmentChoice
  /**
   * Settings as they are being edited. Adds what every run location would do,
   * what runs now, and the last setup that the Host did itself.
   */
  draft?: RunPlaceInput
}

/** The answer for a workspace of this Host. */
export async function forecastHere(
  request: EnvironmentForecastRequest
): Promise<EnvironmentForecast> {
  const { projectId, sessionId, agentId, environment, draft } = request
  const db = getDb()
  const [project, session] = await Promise.all([
    projectId ? db.projects.get(projectId) : undefined,
    sessionId ? db.sessions.get(sessionId) : undefined,
  ])
  const context = session?.executionContext
  const ownFolder =
    context && context.projectId === projectId ? resolveSessionWorkspaceRoot(context) : undefined
  const executionRoot =
    ownFolder ??
    (projectId && knownHostRoots(projectId)[0]) ??
    (project && primaryRootOf(project)?.path) ??
    null
  const [forecast, last, setup] = await Promise.all([
    forecastRun(
      {
        ...(projectId && { projectId }),
        ...(environment && { environment }),
        ...(draft && { draft }),
        project: project ?? null,
        executionRoot,
      },
      defaultRunEnvironmentSources()
    ),
    agentId ? lastRun(agentId, session) : undefined,
    draft && environment?.kind === "environment" && executionRoot
      ? listEnvironmentRuns(environment.environmentId).then((runs) =>
          latestSetupRun(runs, {
            hostKey: currentEnvironmentHostKey(),
            executionRoot,
            scope: ownFolder ? context!.location : "local",
          })
        )
      : undefined,
  ])
  return {
    ...forecast,
    ...started(request, forecast),
    ...(last && { last }),
    ...(setup && { setup: setupStatus(setup) }),
  }
}

function setupStatus({
  status,
  startedAt,
  completedAt,
  error,
  notices,
}: ProjectEnvironmentRun): SetupStatus {
  return {
    status,
    startedAt,
    ...(completedAt !== undefined && { completedAt }),
    ...(error !== undefined && { error }),
    ...(notices && { notices }),
  }
}

/** What runs now, for settings being edited. Only the window that started it knows. */
function started(
  { projectId, draft }: EnvironmentForecastRequest,
  { next }: EnvironmentForecast
): Pick<EnvironmentForecast, "instances"> {
  if (!projectId || !draft) return {}
  const digest = next.kind === "placed" ? next.specDigest : undefined
  return { instances: sandboxInstances(projectId, digest) }
}

/** What the conversation's last run got, for one that this window or Host started. */
async function lastRun(
  agentId: string,
  session: ChatSession | undefined
): Promise<RunResult | undefined> {
  if (!session) return undefined
  const directory = await resolveEffectiveCwdForSession(session)
  const outcome = runEnvironmentOutcome(agentId, directory)
  return outcome && runResult(outcome, agentId, directory)
}

/** The answer of the Host that this window's work runs on. */
export async function environmentForecast(
  request: EnvironmentForecastRequest
): Promise<EnvironmentForecast> {
  const ask = (args: EnvironmentForecastRequest) =>
    transport.call<EnvironmentForecast>("project_environment_preview", { ...args })
  if (!isPairedWorkspaceClient()) return forecastHere(request)
  if (!getActiveRemoteTransport()) return ask(request)
  // This desktop starts the runs there, so it knows how they went.
  const { sessionId, agentId, projectId, environment, draft } = request
  const [answer, last] = await Promise.all([
    projectId ? ofDrivenHost({ projectId, sessionId, environment, draft }, ask) : ask({}),
    agentId && sessionId ? lastRun(agentId, await getDb().sessions.get(sessionId)) : undefined,
  ])
  return { ...answer, ...started(request, answer), ...(last && { last }) }
}

async function ofDrivenHost(
  request: Omit<EnvironmentForecastRequest, "agentId"> & { projectId: string },
  ask: (args: EnvironmentForecastRequest) => Promise<EnvironmentForecast>
): Promise<EnvironmentForecast> {
  const { projectId, environment, draft } = request
  const held = await drivenHostEnvironments(projectId)
  if (held) return ask({ ...request, projectId: held.hostProjectId })
  // The Host gets this workspace with the first run, together with the
  // environments this desktop has for it.
  const chosen = draft
    ? undefined
    : usableEnvironment(
        chooseEnvironment(await storedWorkspaceEnvironments(projectId), environment)
      )
  return ask({ projectId, draft: draft ?? { runtime: chosen?.runtime, policy: chosen?.policy } })
}
