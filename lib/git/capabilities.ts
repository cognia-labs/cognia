/**
 * What Source Control can do from where it is open. Two things decide it: the
 * Host the commands go to (which ones it has, and which this device may run)
 * and the room on screen. A phone shows the daily work and leaves the tools
 * that need a second column to the computer. A folder on an SSH host is read
 * here and worked on in a terminal there.
 */

import {
  resolveUserActionAvailability,
  type OperationAvailability,
  type RuntimeSnapshot,
} from "@/lib/runtime/operation-availability"

/** What only the wide page opens, and a phone can ask the computer to open. */
export const SOURCE_CONTROL_TOOLS = [
  "blame",
  "clone",
  "compare",
  "rebase",
  "remotes",
  "restore",
  "review",
  "tags",
] as const

export type SourceControlTool = (typeof SOURCE_CONTROL_TOOLS)[number]

export function isSourceControlTool(value: unknown): value is SourceControlTool {
  return SOURCE_CONTROL_TOOLS.some((tool) => tool === value)
}

interface Feature {
  id: string
  /** What it takes to look at it. */
  read?: readonly string[]
  /** What it takes to use it. */
  write?: readonly string[]
  /** It has no narrow layout. */
  tool?: SourceControlTool
  /** It also runs against a folder on an SSH host. */
  ssh?: true
}

/** In the order a person meets them: the change, the branch, the past, the rest. */
export const SOURCE_CONTROL_FEATURES = [
  { id: "changes", read: ["git_status", "git_diff_file"], ssh: true },
  { id: "stage", write: ["git_stage", "git_unstage"] },
  { id: "commit", write: ["git_commit"] },
  { id: "discard", write: ["git_discard"] },
  { id: "conflicts", write: ["git_resolve_conflict"] },
  { id: "sync", write: ["git_fetch", "git_pull", "git_push"] },
  { id: "branches", read: ["git_branches"], write: ["git_checkout_branch", "git_create_branch"] },
  { id: "merge", write: ["git_merge", "git_rebase"] },
  { id: "stacks", read: ["git_stack_parents"], write: ["git_stack_restack"] },
  { id: "worktrees", read: ["git_worktree_list"], write: ["git_worktree_add"] },
  { id: "history", read: ["git_log"] },
  { id: "stash", read: ["git_stash_list"], write: ["git_stash_push"] },
  { id: "recovery", read: ["git_recovery_list"], write: ["git_recovery_restore"] },
  { id: "pullRequest" },
  { id: "agentChanges", read: ["task_workspace_changeset_list"], ssh: true },
  { id: "submodules", read: ["git_submodules"], write: ["git_submodule_update"] },
  { id: "lfs", read: ["git_lfs_status"], write: ["git_lfs_pull"] },
  { id: "identity", read: ["git_identity_report"], write: ["git_set_identity"] },
  { id: "review", read: ["git_diff_file"], tool: "review" },
  { id: "compare", read: ["git_diff_refs_files"], tool: "compare" },
  { id: "blame", read: ["git_blame"], tool: "blame" },
  { id: "restore", write: ["git_restore"], tool: "restore" },
  { id: "rebase", write: ["git_interactive_rebase"], tool: "rebase" },
  { id: "tags", read: ["git_tags"], write: ["git_create_tag"], tool: "tags" },
  { id: "remotes", read: ["git_remotes"], write: ["git_remote_add"], tool: "remotes" },
  { id: "clone", write: ["git_clone"], tool: "clone" },
] as const satisfies readonly Feature[]

export type SourceControlFeatureId = (typeof SOURCE_CONTROL_FEATURES)[number]["id"]

export type SourceControlCapability = { id: SourceControlFeatureId } & (
  | { state: "works" }
  /** It can be looked at; `why` is what keeps it from being used. */
  | { state: "viewOnly"; why: OperationAvailability }
  | { state: "blocked"; why: OperationAvailability }
  /** The Host can do it, and this screen has no room for it. */
  | { state: "computer"; tool: SourceControlTool }
  | { state: "terminal" }
)

export interface SourceControlSurface {
  layout: "wide" | "compact"
  /** `ssh`: a folder on an SSH host, which no Git command of a Host reaches. */
  place: "host" | "ssh"
}

export function sourceControlCapabilities(
  snapshot: RuntimeSnapshot,
  { layout, place }: SourceControlSurface
): SourceControlCapability[] {
  const obstacle = (commands: readonly string[] = []) =>
    commands
      .map((command) => resolveUserActionAvailability(snapshot, command))
      .find((answer) => answer.state !== "available")

  return SOURCE_CONTROL_FEATURES.map((feature: Feature & { id: SourceControlFeatureId }) => {
    const { id, read, write, tool, ssh } = feature
    if (place === "ssh") return { id, state: ssh ? "works" : "terminal" }
    const unreadable = obstacle(read)
    const why = unreadable ?? obstacle(write)
    // The person at the computer needs no permission of this device.
    if (tool && layout === "compact" && (!why || why.state === "requires-grant")) {
      return { id, state: "computer", tool }
    }
    if (!why) return { id, state: "works" }
    return read && !unreadable ? { id, state: "viewOnly", why } : { id, state: "blocked", why }
  })
}
