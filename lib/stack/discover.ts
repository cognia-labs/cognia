/**
 * Finding the stacks in a repository, from the repository.
 *
 * There is no stack table. The parent pointers in git config are the whole
 * record, and everything a stack is — which branches, in what order, on which
 * trunk — falls out of walking them. A projection table would have to be kept
 * in step with `git branch -d`, `git branch -m`, a colleague's push, and a
 * checkout on another machine; the first time it disagreed with `git log` it
 * would be worse than not existing.
 *
 * What is NOT derivable from git is which pull request a branch has, and that
 * is not stored either — it is one lookup per branch against the forge, which
 * is also the only way to notice that somebody closed one.
 *
 * # A branch with two children is two stacks
 *
 * Nothing stops a person branching twice off the same layer, and the result is
 * two chains sharing a prefix. Each is returned separately, with the shared
 * layers appearing in both, because that is what they are: two independent
 * things to publish, restack and land, which happen to rest on the same work.
 */

import type { ForgePullRequest, ForgeStackAdapter } from "./forge/types"
import { baseBranches, type Stack, type StackAuthoringModel } from "./model"

export interface DiscoverStacksDeps {
  /** Every recorded parent pointer, as `[child, parent]`. */
  parents(repositoryRoot: string): Promise<Array<[string, string]>>
}

const DEFAULT_DEPS: DiscoverStacksDeps = {
  parents: async (repositoryRoot) => {
    const { gitStackParents } = await import("@/lib/git/commands")
    return gitStackParents(repositoryRoot)
  },
}

export interface DiscoverStacksInput {
  repositoryRoot: string
  /** Authoring model to stamp on what is found. Defaults to branch-per-layer. */
  model?: StackAuthoringModel
}

/** Stable id for a chain, so a caller can key UI state on it across reloads. */
export function stackIdFor(tipBranch: string): string {
  return `stack:${tipBranch}`
}

export interface StackGraph {
  /** Every stack, each bottom layer first. */
  stacks: Stack[]
  /**
   * Branches recorded as each other's parent, each loop starting at its
   * alphabetically first branch. A loop has no bottom, so it is no stack; it is
   * listed because clearing one of its pointers is how somebody repairs it.
   */
  loops: string[][]
}

/** Every stack recorded in this repository. Loops are left out. */
export async function discoverStacks(
  input: DiscoverStacksInput,
  deps?: Partial<DiscoverStacksDeps>
): Promise<Stack[]> {
  return (await readStackGraph(input, deps)).stacks
}

export async function readStackGraph(
  input: DiscoverStacksInput,
  deps?: Partial<DiscoverStacksDeps>
): Promise<StackGraph> {
  const resolved: DiscoverStacksDeps = { ...DEFAULT_DEPS, ...deps }
  const pairs = await resolved.parents(input.repositoryRoot)
  const parentOf = new Map(pairs)
  const hasChild = new Set(pairs.map(([, parent]) => parent))

  const stacks: Stack[] = []
  for (const [child] of pairs) {
    // Only start from a tip. Every other branch is reached while walking one.
    if (hasChild.has(child)) continue
    const chain = walkDown(child, parentOf)
    if (!chain) continue
    const { layers, trunk } = chain
    stacks.push({
      id: stackIdFor(child),
      repositoryRoot: input.repositoryRoot,
      trunk,
      model: input.model ?? "branchPerLayer",
      layers: layers.map((branch, order) => ({
        id: branch,
        branch,
        title: branch,
        order,
      })),
    })
  }
  // Deterministic: the tip branch names, sorted. A list that reorders itself
  // between reads makes a panel impossible to use.
  return {
    stacks: stacks.sort((left, right) => left.id.localeCompare(right.id)),
    loops: findLoops(parentOf),
  }
}

function findLoops(parentOf: Map<string, string>): string[][] {
  const loops: string[][] = []
  const settled = new Set<string>()
  for (const start of [...parentOf.keys()].sort()) {
    const path: string[] = []
    let current: string | undefined = start
    while (current !== undefined && !settled.has(current) && !path.includes(current)) {
      path.push(current)
      current = parentOf.get(current)
    }
    if (current !== undefined && path.includes(current))
      loops.push(path.slice(path.indexOf(current)))
    for (const branch of path) settled.add(branch)
  }
  return loops
}

/**
 * Walk from a tip down to the first branch with no recorded parent.
 *
 * Returns null on a pointer cycle. The visited set is the guard: without it a
 * loop spins forever, and a loop is exactly what a mistyped `git config` makes.
 */
function walkDown(
  tip: string,
  parentOf: Map<string, string>
): { layers: string[]; trunk: string } | null {
  const layers: string[] = []
  const visited = new Set<string>()
  let current = tip
  for (;;) {
    if (visited.has(current)) return null
    visited.add(current)
    layers.unshift(current)
    const parent = parentOf.get(current)
    if (!parent) {
      // `current` has no parent, so it is the bottom layer and its own base is
      // unknown to us. This only happens for a tip with no pointer at all,
      // which `discoverStacks` never starts from.
      return null
    }
    if (!parentOf.has(parent)) {
      return { layers, trunk: parent }
    }
    current = parent
  }
}

export type PullRequestMatch =
  | { kind: "none" }
  | { kind: "found"; pullRequest: ForgePullRequest }
  /** Several are open and none of them is on the expected base. */
  | { kind: "ambiguous"; numbers: number[] }

/**
 * Which of a branch's pull requests is this layer's.
 *
 * An open one on the base the layer should have, else the only open one: its
 * base has drifted and is the caller's to correct. With none open, one that
 * landed counts only when it landed exactly the commit the branch is at, since
 * a branch name gets used again.
 */
export function matchPullRequest(
  candidates: readonly ForgePullRequest[],
  expected: { baseBranch: string; headSha?: string | null }
): PullRequestMatch {
  const open = candidates.filter((candidate) => candidate.state === "open")
  const onBase = open.find((candidate) => candidate.baseBranch === expected.baseBranch)
  if (onBase) return { kind: "found", pullRequest: onBase }
  if (open.length === 1) return { kind: "found", pullRequest: open[0]! }
  if (open.length > 1) {
    return { kind: "ambiguous", numbers: open.map((candidate) => candidate.number) }
  }
  const landed = candidates.find(
    (candidate) =>
      candidate.state === "merged" &&
      Boolean(expected.headSha) &&
      candidate.headSha === expected.headSha
  )
  return landed ? { kind: "found", pullRequest: landed } : { kind: "none" }
}

/**
 * Each layer's pull request, or why there is none to name.
 *
 * One lookup per branch. Not cached: a cached pull request number outlives the
 * pull request being closed, and a stack panel showing a link to a closed pull
 * request is how someone merges the wrong thing. A lookup that fails fails the
 * whole read, because "could not be read" is not "does not have one".
 */
export async function lookUpPullRequests(
  stack: Pick<Stack, "trunk" | "layers">,
  repository: string,
  adapter: Pick<ForgeStackAdapter, "listByBranch">,
  heads?: ReadonlyMap<string, string>
): Promise<Map<string, PullRequestMatch>> {
  const bases = baseBranches(stack)
  return new Map(
    await Promise.all(
      stack.layers.map(async (layer) => {
        const candidates = await adapter.listByBranch(repository, layer.branch)
        const match = matchPullRequest(candidates, {
          baseBranch: bases.get(layer.branch) ?? stack.trunk,
          headSha: heads?.get(layer.branch),
        })
        return [layer.branch, match] as const
      })
    )
  )
}
