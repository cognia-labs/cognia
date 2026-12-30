/**
 * The workspace a scheduled run resolves against: what `resolveSendOptions`
 * sees as the turn's `activeProject`, and the Workspace Trust verdict over it.
 *
 * That is the one named by the run's owning `projectId`, never the one active
 * in the UI (ADR-0144). A schedule fires for the workspace that owns its
 * conversation, which is rarely the one on screen when the timer fires, and
 * often nothing is on screen at all. Goes through `resolveSessionWorkspace`,
 * the resolver interactive chat uses, with no active-workspace fallback. A
 * workspace that no longer exists resolves to `null`, as it does for an
 * interactive turn.
 *
 * Read from Dexie rather than `useProjectStore`: the headless Node backend and a
 * timer firing before the renderer hydrates have no store to read.
 *
 * Own module because both the chat-style executors and the headless goal
 * runner resolve it, and the executor index already imports the goal path.
 */

import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { CogniaDB } from "@/lib/db/schema"
import { listEnabledSkillsByIds } from "@/lib/db/skills"
import { getAllProjects } from "@/lib/db/projects"
import { allRootPaths } from "@/lib/workspace/roots"
import { resolveSessionWorkspace } from "@/lib/workspace/session-workspace"
import {
  resolveWorkspaceTrustForSend,
  type WorkspaceTrustForSend,
} from "@/lib/workspace/trust-gate"
import { loggers } from "@cognia/logging"

const log = loggers.scheduler

export async function listAvailableTaskSkillIds(
  ids: string[],
  projectId: string | null,
  pluginSkill?: (id: string) => unknown,
  db?: CogniaDB
): Promise<Set<string>> {
  const scope = projectId ? { projectId } : { workspaceScoped: false }
  const host = await listEnabledSkillsByIds(ids, scope, db)
  const available = new Set(host.map((skill) => skill.id))
  const missing = ids.filter((id) => !available.has(id))
  if (missing.length) {
    const getSkill =
      pluginSkill ?? (await import("@/lib/plugin/registries/skill-registry")).getSkill
    for (const id of missing) if (getSkill(id)) available.add(id)
  }
  return available
}

export interface OwningWorkspace {
  /** The run's workspace, or `null` when it names none or it no longer exists. */
  project: Project | null
  /**
   * The run names a workspace, but the workspace list could not be read. The
   * roots it would work in are unknown, so Workspace Trust treats it as
   * unverified rather than as "no workspace" (which is ungated).
   */
  readFailed: boolean
  /**
   * The run names a workspace that no longer exists. Not the same as
   * naming none: the task was bound to a workspace's roots, skills and trust,
   * and running it unbound would quietly drop all three. The executors refuse
   * the run and say to rebind the task ({@link missingOwningWorkspaceError}).
   */
  missing?: true
}

/** The run's error when its owning workspace is gone. */
export function missingOwningWorkspaceError(projectId: string): string {
  return `The workspace this task runs in (${projectId}) no longer exists. Bind the task to another workspace, or unbind it, and run it again.`
}

export async function loadOwningWorkspace(
  projectId: string | null | undefined,
  logContext: Record<string, string>
): Promise<OwningWorkspace> {
  if (!projectId) return { project: null, readFailed: false }
  try {
    const project = resolveSessionWorkspace({ projectId }, await getAllProjects())
    if (!project) {
      log.warn("Scheduler: the owning workspace no longer exists; refusing the run", {
        ...logContext,
        projectId,
      })
      return { project: null, readFailed: false, missing: true }
    }
    return { project, readFailed: false }
  } catch (err) {
    log.warn("Scheduler: loading the owning workspace failed; running in Restricted Mode", {
      ...logContext,
      projectId,
      err: String(err),
    })
    return { project: null, readFailed: true }
  }
}

/** Workspace Trust as a scheduled run applies and reports it. */
export interface ScheduledWorkspaceTrust extends WorkspaceTrustForSend {
  /**
   * The workspace or the Host's trust could not be read. The run is restricted
   * without a verdict and every known root is reported as untrusted: a trust
   * question nobody could answer is not an answer of "yes".
   */
  unverified?: true
}

/**
 * Workspace Trust for a scheduled run, decided by the gate interactive chat
 * uses (`resolveWorkspaceTrustForSend`) over the run's owning workspace: the
 * Host's verdict, the same on the desktop and the headless Node backend. An untrusted
 * workspace runs in Restricted Mode: `resolveSendOptions` denies every
 * disk/host-mutating tool, no trust proof is sent, so the sidecar loads no
 * native SDK skills/plugins from it, and the sidecar asks the Host again at
 * every mutating tool call. Fails closed when the workspace or the Host cannot
 * be read.
 */
export async function resolveScheduledWorkspaceTrust(
  owning: OwningWorkspace,
  logContext: Record<string, string>
): Promise<ScheduledWorkspaceTrust> {
  if (owning.readFailed) {
    return { restricted: true, trustedRoots: [], untrustedRoots: [], unverified: true }
  }
  try {
    return await resolveWorkspaceTrustForSend(owning.project)
  } catch (err) {
    log.warn("Scheduler: Workspace Trust check failed; running in Restricted Mode", {
      ...logContext,
      err: String(err),
    })
    return {
      restricted: true,
      trustedRoots: [],
      untrustedRoots: owning.project ? allRootPaths(owning.project) : [],
      unverified: true,
    }
  }
}
