/**
 * The git half of a stack, as a person's own action.
 *
 * On another Host each write to Git has to carry an approval lease for exactly
 * that command, which `runGitUserAction` mints. The stack engine's own defaults
 * do not ask for one, because they also run with nobody there; a surface with a
 * button passes these instead.
 *
 * One lease per call: a restack that first records a parent, then moves the
 * branches and pushes them is three commands.
 */

import {
  gitCreateBranch,
  gitFetch,
  gitStackCancel,
  gitStackPush,
  gitStackRestack,
  gitStackRevert,
  gitStackSetParent,
  runGitUserAction,
} from "@/lib/git/commands"

/** `write`, run under a lease for `command`. */
function asPerson<Args extends unknown[], Result>(
  command: string,
  write: (...args: Args) => Promise<Result>
): (...args: Args) => Promise<Result> {
  return (...args) => runGitUserAction(command, () => write(...args))
}

export const personStackGit = {
  setParent: asPerson("git_stack_set_parent", gitStackSetParent),
  restack: asPerson("git_stack_restack", gitStackRestack),
  push: asPerson("git_stack_push", gitStackPush),
  revert: asPerson("git_stack_revert", gitStackRevert),
  cancel: asPerson("git_stack_cancel", gitStackCancel),
  createBranch: asPerson("git_create_branch", gitCreateBranch),
  fetch: asPerson("git_fetch", (repositoryRoot: string, remote: string) =>
    gitFetch(repositoryRoot, remote)
  ),
}

/**
 * What each thing a person does to a stack writes. All of it has to be allowed
 * before the button is, or it stops half-way through.
 */
export const STACK_ACTION_COMMANDS = {
  record: ["git_stack_set_parent"],
  newLayer: ["git_create_branch", "git_stack_set_parent"],
  restack: ["git_stack_set_parent", "git_stack_restack"],
  restackAndPush: ["git_stack_set_parent", "git_stack_restack", "git_stack_push"],
  undo: ["git_stack_revert"],
  keepAsBranch: ["git_create_branch"],
  abandon: ["git_stack_cancel"],
  publish: ["git_stack_push"],
  land: ["git_fetch", "git_stack_set_parent", "git_stack_restack", "git_stack_push"],
} as const satisfies Record<string, readonly string[]>

export type StackAction = keyof typeof STACK_ACTION_COMMANDS
