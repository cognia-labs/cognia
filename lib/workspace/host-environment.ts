/**
 * How a workspace's work runs, sent to the Host that runs it.
 *
 * An always-on Host runs a workspace's work in the container its environment
 * asks for, or as host processes when the environment opts out (ADR-0224).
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
  transferredEnvironment,
  type ProjectMutateResult,
} from "@/lib/workspace/project-transfer"
import { useProjectStore } from "@/stores/project/project-store"

function projectOf(projectId: string) {
  return useProjectStore.getState().projects.find((project) => project.id === projectId)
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
  const previous = await transferredEnvironment(before)
  return async (undo) => {
    const project = projectOf(projectId) ?? before
    const environment = (await transferredEnvironment(project)) ?? null
    if (canonicalJson(previous ?? null) === canonicalJson(environment)) return
    // The Default workspace is each device's own; its work always runs in a container.
    const copy = handoffProject(project, environment)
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
