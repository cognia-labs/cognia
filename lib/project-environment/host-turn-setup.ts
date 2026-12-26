/**
 * The setup of this Host's own environment for a turn a paired device sent.
 *
 * Environments do not sync. A project on a paired device still names its
 * default one, and a chat of that project runs in it, but the device holds
 * neither its script nor its variables. The device says so on the send
 * (`HOST_ENVIRONMENT_SETUP_OPTION`), and the Host prepares the working copy the
 * way it does for a chat typed on it.
 *
 * Only a desktop Host has setups of its own. An always-on Host knows the
 * environments of its devices without their scripts (`docs/adr/0224`).
 */

import type { ChatSession } from "@cognia/agent-config-types"

import { getProjectEnvironment } from "@/lib/db/project-environments"
import { personalEgressFenced } from "@/lib/execution/personal-egress"

import { executeProjectEnvironment } from "./executor"
import { resolveEnvironmentForRun } from "./resolve-environment"

export type HostTurnSetupResult =
  | { ok: true }
  | {
      ok: false
      code: "environment_unavailable" | "environment_setup_failed" | "environment_setup_owner_only"
      message: string
    }

export interface HostTurnSetupInput {
  session: Pick<ChatSession, "id" | "executionContext">
  /** The turn's final working directory. */
  executionRoot?: string
  /** The turn's run on this Host. Absent when the Host does not track runs. */
  executionRunId?: string
  /**
   * Whether the Host's owner sent the turn. Setup runs with the owner's
   * secrets over files a member's turns can change, so a member never starts it.
   */
  owner: boolean
  signal?: AbortSignal
}

export async function setUpHostTurnEnvironment(
  input: HostTurnSetupInput
): Promise<HostTurnSetupResult> {
  const context = input.session.executionContext
  if (!context?.environmentId) return { ok: true }
  const stored = await getProjectEnvironment(context.environmentId)
  if (!stored || stored.projectId !== context.projectId) {
    return {
      ok: false,
      code: "environment_unavailable",
      message: "The selected project environment is not available on this Host.",
    }
  }
  const executionRoot = input.executionRoot ?? context.projectRoot
  try {
    const { environment } = await resolveEnvironmentForRun({
      environment: stored,
      executionRoot,
      surface: "interactive",
      projectId: context.projectId,
    })
    if (!input.owner) {
      const script = environment.setupScript
      const hasSetup =
        environment.isEnabled &&
        (environment.bootstrapAgent?.enabled === true ||
          [script.default, ...Object.values(script.byOs ?? {})].some((text) => text?.trim()))
      return hasSetup
        ? {
            ok: false,
            code: "environment_setup_owner_only",
            message: "Only this Host's owner can run the setup of its environment.",
          }
        : { ok: true }
    }
    const sessionId = input.session.id
    const setup = await executeProjectEnvironment({
      environment,
      // Without a run record only the conversation's own marks say whether its
      // content may meet a script that reaches the network.
      credentialContext: input.executionRunId
        ? { sessionId, executionRunId: input.executionRunId }
        : (await personalEgressFenced({ sessionId, sessionDerived: true }))
          ? { sessionId, personalEgressBlocked: true }
          : { sessionId },
      executionRoot,
      scope: context.location,
      surface: "interactive",
      ...(input.signal ? { signal: input.signal } : {}),
    })
    if (setup.success) return { ok: true }
    return {
      ok: false,
      code: "environment_setup_failed",
      message: setup.error ?? "The setup of the project environment failed.",
    }
  } catch (error) {
    return {
      ok: false,
      code: "environment_setup_failed",
      message: error instanceof Error ? error.message : String(error),
    }
  }
}
