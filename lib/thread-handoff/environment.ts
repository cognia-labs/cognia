/**
 * The environment a conversation goes on with on another Host (ADR-0281).
 *
 * Settled before anything is sent. The other Host owns its workspace's
 * environments, so the one this conversation uses may be missing or switched
 * off there. Then the person chooses: nothing here picks a stand-in, because
 * another environment can ask for the opposite.
 */

import type { ChatSession } from "@cognia/agent-config-types"
import {
  contextEnvironment,
  environmentDefinition,
  storedWorkspaceEnvironments,
  type EnvironmentWriteResult,
} from "@/lib/db/project-environments"
import { getDb } from "@/lib/db/schema"
import {
  chooseEnvironment,
  environmentWorkspaceOf,
  type ChosenEnvironment,
} from "@/lib/project-environment/environment-choice"
import { openRemoteHostTarget } from "@/lib/remote-host/target-transport"
import {
  callApprovedOnHost,
  hostWorkspaceOf,
  type HostCaller,
} from "@/lib/workspace/host-workspace"
import type {
  EnvironmentChoice,
  ProjectEnvironment,
} from "@cognia/plugin-contract/types/project-environment"

/** Where a conversation goes on: the target's own workspace, and the environment in it. */
export interface HandoffWorkspace {
  /** Absent: the target has no such workspace, or none was looked for. */
  projectId?: string
  /** Absent: the target workspace's default. */
  environment?: EnvironmentChoice
}

/** Why the conversation's environment cannot be used on the target as it is. */
export type HandoffEnvironmentProblem = "missing" | "disabled" | "gone"

export type HandoffEnvironmentPlan =
  | { kind: "settled"; workspace: HandoffWorkspace }
  | {
      kind: "ask"
      problem: HandoffEnvironmentProblem
      /** The environment's name, when it still has one. */
      name?: string
      projectId?: string
      /** What the workspace has to offer on the target. */
      offered: ProjectEnvironment[]
      /** This device's definition, when the target could take it over. */
      copy: ProjectEnvironment | null
    }

/** What the person can answer. */
export type HandoffEnvironmentAnswer =
  | Exclude<EnvironmentChoice, { kind: "default" }>
  /** Give the target this device's definition, and use that. */
  | { kind: "copy" }

/**
 * The choice a conversation takes along. One that works outside a workspace's
 * checkout uses no environment here, so it must not pick one up elsewhere.
 */
export function carriedEnvironment(
  session: Pick<ChatSession, "executionContext">
): EnvironmentChoice | undefined {
  return environmentWorkspaceOf(session.executionContext)
    ? session.executionContext?.environment
    : { kind: "none" }
}

/**
 * Compare what the conversation uses here with what the target has.
 *
 * `travels`: a workspace the target does not have is made there first, with
 * this device's environments. Without it such a conversation is refused by the
 * target anyway, and there is nothing to ask about.
 */
export async function planHandoffEnvironment(
  session: Pick<ChatSession, "projectId" | "executionContext">,
  host: HostCaller,
  { travels }: { travels: boolean }
): Promise<HandoffEnvironmentPlan> {
  const carried = carriedEnvironment(session)
  const project = session.projectId ? await getDb().projects.get(session.projectId) : undefined
  if (!project) return settled({ environment: carried })

  const { project: found, ...held } = await hostWorkspaceOf(host, project)
  const at = found ? { projectId: found.id } : {}
  if (!found && !travels) return settled({ environment: carried })
  const target = found ? held : await storedWorkspaceEnvironments(project.id)

  const here = await contextEnvironment(session.executionContext)
  const there = chooseEnvironment(target, carried)
  if (sameEnvironment(here, there)) return settled({ ...at, environment: carried })
  if (here.kind === "none") return settled({ ...at, environment: { kind: "none" } })
  const offered = target.environments.filter((environment) => environment.isEnabled)
  if (here.kind === "unavailable") {
    return {
      kind: "ask",
      problem: "gone",
      ...(here.name ? { name: here.name } : {}),
      ...at,
      offered,
      copy: null,
    }
  }
  const { environment } = here
  if (offered.some(({ id }) => id === environment.id)) {
    return settled({ ...at, environment: { kind: "environment", environmentId: environment.id } })
  }
  // Switched off there is its owner's decision. A copy would go around it.
  const disabled = target.environments.some(({ id }) => id === environment.id)
  return {
    kind: "ask",
    problem: disabled ? "disabled" : "missing",
    name: environment.name,
    ...at,
    offered,
    copy: disabled ? null : environment,
  }
}

const settled = (workspace: HandoffWorkspace): HandoffEnvironmentPlan => ({
  kind: "settled",
  workspace,
})

function sameEnvironment(left: ChosenEnvironment, right: ChosenEnvironment): boolean {
  if (left.kind === "none") return right.kind === "none"
  return (
    left.kind === "environment" &&
    right.kind === "environment" &&
    left.environment.id === right.environment.id
  )
}

/** Whether the person can still get what they answered. */
function answers(
  plan: Extract<HandoffEnvironmentPlan, { kind: "ask" }>,
  answer: HandoffEnvironmentAnswer
): boolean {
  if (answer.kind === "copy") return plan.copy !== null
  return answer.kind === "none" || plan.offered.some(({ id }) => id === answer.environmentId)
}

/** Write this device's definition on the target, whose owner approves it as it is sent. */
async function copyToHost(
  copy: ProjectEnvironment,
  projectId: string,
  host: HostCaller
): Promise<EnvironmentChoice> {
  const saved = await callApprovedOnHost<EnvironmentWriteResult>(host, "project_environment_save", {
    environment: { ...environmentDefinition(copy), projectId },
    baseRevision: null,
  })
  if (!saved.ok) throw new Error(`thread_handoff_environment_${saved.reason}`)
  return { kind: "environment", environmentId: copy.id }
}

/**
 * Settle the environment with the target, or say what the person has to
 * answer. The target is asked again with every answer, so one that no longer
 * fits what it has is a question again. Throws `HostConsentRequiredError`
 * while its owner has not approved a copy.
 */
export async function settleHandoffEnvironment(
  session: Pick<ChatSession, "projectId" | "executionContext">,
  hostRef: string,
  options: { travels: boolean; answer?: HandoffEnvironmentAnswer },
  openTarget: (
    hostRef: string
  ) => Promise<{ transport: HostCaller; close(): void }> = openRemoteHostTarget
): Promise<HandoffEnvironmentPlan> {
  const remote = await openTarget(hostRef)
  try {
    const plan = await planHandoffEnvironment(session, remote.transport, options)
    const { answer } = options
    if (plan.kind === "settled" || !answer || !answers(plan, answer)) return plan
    return settled({
      ...(plan.projectId ? { projectId: plan.projectId } : {}),
      environment:
        answer.kind === "copy"
          ? await copyToHost(plan.copy!, plan.projectId!, remote.transport)
          : answer,
    })
  } finally {
    remote.close()
  }
}
