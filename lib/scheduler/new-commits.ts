/**
 * Whether the workspace's current branch has a commit the last successful run
 * did not see. Reads the local repository only, and always the one on this
 * machine: a window showing another Host must not send the question there.
 */

import type { GitCommit } from "@cognia/plugin-contract/types/git/index"

import { getAllProjects } from "@/lib/db/projects"
import { taskWorkspaceHostTransport } from "@/lib/task-workspace/origin"
import { primaryRootOf } from "@/lib/workspace/roots"

import type { NewCommitsReading } from "./run-conditions"

/**
 * How far back from the commit last seen a branch that went back is
 * recognised. One that went back further reads as new and runs once.
 */
const WALK_BACK = 200

type Log = (repoPath: string, maxCount: number, startRef?: string) => Promise<GitCommit[]>

const localLog: Log = (repoPath, maxCount, startRef) =>
  taskWorkspaceHostTransport().call<GitCommit[]>("git_log", {
    repoPath,
    maxCount,
    skip: 0,
    ...(startRef ? { startRef } : {}),
  })

async function workspaceRoot(projectId: string): Promise<string> {
  const project = (await getAllProjects()).find((candidate) => candidate.id === projectId)
  if (!project) throw new Error("its workspace is not on this device")
  const path = primaryRootOf(project)?.path?.trim()
  if (!path) throw new Error("its workspace has no folder")
  return path
}

export async function readNewCommits(
  projectId: string,
  seen: string | undefined,
  log: Log = localLog
): Promise<NewCommitsReading> {
  const root = await workspaceRoot(projectId)
  const [head] = (await log(root, 1)).map((commit) => commit.hash)
  if (!head) return { fresh: false }
  if (!seen) return { head, fresh: true }
  if (seen === head) return { head, fresh: false }
  // The branch may have gone back to an older commit, by a reset or a switch.
  // A commit that is gone (a rebase, another repository) leaves nothing to
  // compare with, so what is there now is new.
  const before = await log(root, WALK_BACK, seen).catch(() => [])
  return { head, fresh: !before.some((commit) => commit.hash === head) }
}
