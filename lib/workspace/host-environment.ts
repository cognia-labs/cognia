/**
 * How a workspace's work runs, sent to the Host that runs it.
 *
 * An always-on Host runs a workspace's work in the container its environment
 * asks for, or as host processes when the environment opts out (ADR-0224). A
 * chat can name any of the workspace's environments, so the Host has all that
 * say how work runs, and which one is the default.
 * Environments do not sync, and that Host has no screen to choose on. A phone,
 * a web page or a desktop driving the Host edits its own copy, so an edit that
 * changes the answer is sent along with `project_mutate`. The Host asks for the
 * owner's approval, and a desktop Host keeps its own settings.
 */

import { nanoid } from "nanoid"

import { canonicalJson } from "@/lib/project-environment/setup-reuse"
import { approvalAwareTransport, runWorkspaceUserAction } from "@/lib/task-workspace/user-action"
import { isPairedWorkspaceClient } from "@/lib/workspace/project-writes"
import {
  handoffProject,
  transferredEnvironments,
  type ProjectMutateResult,
  type TransferredEnvironments,
} from "@/lib/workspace/project-transfer"
import { useProjectStore } from "@/stores/project/project-store"

function projectOf(projectId: string) {
  return useProjectStore.getState().projects.find((project) => project.id === projectId)
}

/** What the Host acts on: a name, or the order, is not that. */
function hostView(sent: TransferredEnvironments | undefined): string {
  return canonicalJson({
    default: sent?.defaultEnvironmentId ?? null,
    runtimes: Object.fromEntries(
      (sent?.environments ?? []).map(({ id, runtime }) => [id, runtime ?? null])
    ),
  })
}

/**
 * Call before an edit to a workspace's environments, and call what it answers
 * after the edit. That tells the paired Host when the edit changed how the
 * workspace's work runs. When the Host cannot be told, `undo` puts the edit
 * back and the error is thrown: this device must not show a setting that the
 * Host does not follow.
 */
export async function trackHostEnvironment(
  projectId: string
): Promise<(undo: () => Promise<void>) => Promise<void>> {
  const before = isPairedWorkspaceClient() ? projectOf(projectId) : undefined
  if (!before) return async () => {}
  const previous = await transferredEnvironments(before)
  return async (undo) => {
    const project = projectOf(projectId) ?? before
    const next = await transferredEnvironments(project)
    if (hostView(previous) === hostView(next)) return
    // The Host keeps what it was sent, so an environment that no longer says
    // how work runs, or is gone, is sent once more without its runtime.
    const kept = next?.environments ?? []
    const cleared = (previous?.environments ?? [])
      .filter((sent) => !kept.some((environment) => environment.id === sent.id))
      .map(({ id, name }) => ({ id, name }))
    // The Default workspace is each device's own; its work always runs in a container.
    const copy = handoffProject(project, { ...next, environments: [...kept, ...cleared] })
    if (!copy) return
    try {
      await runWorkspaceUserAction("project_mutate", () =>
        approvalAwareTransport.call<ProjectMutateResult>("project_mutate", {
          operation: "upsert",
          operationId: `environment:${nanoid()}`,
          project: copy,
        })
      )
    } catch (error) {
      await undo()
      throw error
    }
  }
}
