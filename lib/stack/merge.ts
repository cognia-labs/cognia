/**
 * Landing a stack, bottom layer first.
 *
 * # The problem every stack tool has here
 *
 * Merging the bottom layer changes the trunk, and every layer above it is
 * based on commits that are no longer how the trunk got there. With a squash
 * or a rebase merge the bottom layer's commits are REWRITTEN into the trunk, so
 * layer 2 still carries the originals: retarget it to the trunk and its pull
 * request shows layer 1's diff a second time, as a conflict.
 *
 * So after each merge the remaining layers move onto the commit the forge
 * produced. That commit is only on the forge, so it is fetched first; the local
 * trunk is where the trunk used to be, and every layer already sits on that.
 * The commits that landed are left behind, because git remembers where the
 * layer's own work starts (`crates/cognia-git/src/stack.rs`). Only a layer that
 * landed as a merge commit needs no move: its own commits are in the trunk, so
 * the ones above it show nothing twice.
 *
 * Order matters within that: restack, push, THEN retarget. Retargeting first
 * leaves the pull request showing every layer below it until the push lands,
 * which is exactly when a reviewer is looking at it.
 *
 * # What is landed is what was checked
 *
 * A layer's pull request is the one on the trunk, at the commit the local
 * branch has. When either differs, somebody pushed or retargeted it since, and
 * landing would bring in something nobody here looked at. The forge is given
 * the same two facts as conditions, for the time between the check and the
 * merge.
 *
 * # Idempotent
 *
 * A stack merge is a sequence of network calls that can fail halfway. What had
 * landed by then is part of the answer, and running it again goes on from
 * there: a layer that landed stays recorded below the next one until that one
 * has been moved off it.
 */

import type { GitStackLayerState } from "@cognia/plugin-contract/types/git/index"

import { matchPullRequest } from "./discover"
import type { Stack, StackLayer } from "./model"
import {
  FORGE_MERGE_REFUSALS,
  ForgeMergeRefusedError,
  type ForgeMergeMethod,
  type ForgeObservation,
  type ForgePullRequest,
  type ForgeStackAdapter,
} from "./forge/types"
import { restackStack, type RestackDeps, type RestackStackResult } from "./restack"
import { validateStack, type StackVerdict } from "./validate"

/**
 * Every reason a layer can be refused, as a runtime list.
 *
 * A surface builds its message key from the reason (`mergeBlocked.${reason}`),
 * which `lint:i18n` cannot see. A new reason without a sentence would render a
 * raw key at the moment somebody's merge stopped, so the list is exported and
 * a catalogue test checks it rather than a person remembering.
 */
export const MERGE_BLOCK_REASONS = [
  ...FORGE_MERGE_REFUSALS,
  "noPullRequest",
  "ambiguousPullRequest",
  "ciFailing",
  "ciPending",
  "ciUnknown",
  "changesRequested",
  "reviewRequired",
  "conflict",
] as const

export type MergeBlockReason = (typeof MERGE_BLOCK_REASONS)[number]

/**
 * Whether this layer may be merged, or why not.
 *
 * `ci: "none"` passes — a repository with no checks configured must still be
 * able to land a stack. `ci: "unknown"` does not: it means the state could not
 * be read, and merging on an unread signal is how a red stack lands.
 */
export function mergeBlockReason(
  observation: Pick<ForgeObservation, "ci" | "review" | "mergeable" | "conflict">
): MergeBlockReason | null {
  if (observation.conflict) return "conflict"
  switch (observation.ci) {
    case "failing":
      return "ciFailing"
    case "pending":
      return "ciPending"
    case "unknown":
      return "ciUnknown"
    case "none":
    case "passing":
      break
  }
  if (observation.review === "changesRequested") return "changesRequested"
  if (observation.review === "reviewRequired") return "reviewRequired"
  if (!observation.mergeable) return "notMergeable"
  return null
}

/**
 * The merge method to use, given what the repository allows.
 *
 * Branch-per-layer prefers a squash: one layer is one logical change and its
 * intermediate commits are workspace noise. Commit-per-pull-request must not
 * squash — each commit IS a pull request, and collapsing it destroys the
 * `Cognia-Change-Id` trailer that identifies the next one.
 *
 * Returns null when the repository allows none of the acceptable methods,
 * which is a refusal rather than a fallback: merging a commit-per-PR stack by
 * squash would silently break every layer above it.
 */
export function chooseMergeMethod(
  model: Stack["model"],
  allowed: readonly ForgeMergeMethod[],
  preferred?: ForgeMergeMethod
): ForgeMergeMethod | null {
  const acceptable: ForgeMergeMethod[] =
    model === "commitPerPullRequest" ? ["rebase", "merge"] : ["squash", "merge", "rebase"]
  if (preferred && acceptable.includes(preferred) && allowed.includes(preferred)) {
    return preferred
  }
  return acceptable.find((method) => allowed.includes(method)) ?? null
}

export interface MergeStackInput {
  stack: Stack
  repository: string
  adapter: ForgeStackAdapter
  /** Overrides the model's preference, when the repository allows it. */
  method?: ForgeMergeMethod
  /** The git remote of `repository`: merges come from here, moved layers go there. */
  remote: string
}

export interface MergedLayer {
  branch: string
  pullRequest: number
  mergeSha: string
  /** Absent when it had landed before this run. */
  method?: ForgeMergeMethod
}

export type MergeStackResult =
  /** The repository allows none of the methods this stack's model can use. */
  | { status: "unsupportedMethod"; allowed: ForgeMergeMethod[] }
  /** The stack is not in a fit state to land. Nothing was done. */
  | { status: "notReady"; verdict: StackVerdict }
  /** A layer is not ready. Everything below it is already merged. */
  | {
      status: "blocked"
      branch: string
      pullRequest: number | null
      reason: MergeBlockReason
      /** The forge's own words, when it was the one to refuse. */
      detail?: string
      merged: MergedLayer[]
    }
  /** Moving the remainder onto the trunk hit a conflict a person must resolve. */
  | {
      status: "conflict"
      branch: string
      worktree: string
      merged: MergedLayer[]
    }
  /** Moving the remainder was refused — the stack is not in a fit state. */
  | {
      status: "restackRefused"
      result: RestackStackResult
      merged: MergedLayer[]
    }
  /** Something failed after at least one layer landed. Running it again goes on. */
  | { status: "interrupted"; branch: string; error: unknown; merged: MergedLayer[] }
  | { status: "merged"; merged: MergedLayer[] }

export interface MergeStackDeps {
  validate(repositoryRoot: string, branches: string[]): Promise<GitStackLayerState[]>
  /** Bring the remote's branches, and with them the merge, into the local repository. */
  fetch(repositoryRoot: string, remote: string): Promise<void>
  restack: typeof restackStack
  setParent: RestackDeps["setParent"]
  sleep(ms: number): Promise<void>
}

const DEFAULT_DEPS: MergeStackDeps = {
  validate: async (repositoryRoot, branches) => {
    const { gitStackValidate } = await import("@/lib/git/commands")
    return gitStackValidate(repositoryRoot, branches)
  },
  fetch: async (repositoryRoot, remote) => {
    const { gitFetch } = await import("@/lib/git/commands")
    await gitFetch(repositoryRoot, remote)
  },
  restack: restackStack,
  setParent: async (repositoryRoot, branch, parent) => {
    const { gitStackSetParent } = await import("@/lib/git/commands")
    return gitStackSetParent(repositoryRoot, branch, parent)
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}

/**
 * How often, and how far apart, a pull request this run has just pushed to or
 * retargeted is read again. The forge takes a moment to notice, and until then
 * it answers about the state before.
 */
const SETTLE_ATTEMPTS = 5
const SETTLE_DELAY_MS = 1_000

export async function mergeStack(
  input: MergeStackInput,
  deps?: Partial<MergeStackDeps>
): Promise<MergeStackResult> {
  const resolved: MergeStackDeps = { ...DEFAULT_DEPS, ...deps }
  const capabilities = await input.adapter.capabilities(input.repository)
  const method = chooseMergeMethod(
    input.stack.model,
    capabilities.allowedMergeMethods,
    input.method
  )
  if (!method) {
    return { status: "unsupportedMethod", allowed: [...capabilities.allowedMergeMethods] }
  }

  const ordered = [...input.stack.layers].sort((left, right) => left.order - right.order)
  const states = await resolved.validate(
    input.stack.repositoryRoot,
    ordered.map((layer) => layer.branch)
  )
  const verdict = validateStack({ stack: input.stack, states })
  if (!verdict.ok) return { status: "notReady", verdict }
  const heads = new Map(states.map((state) => [state.branch, state.head ?? ""]))

  const merged: MergedLayer[] = []
  for (const [index, layer] of ordered.entries()) {
    try {
      const landed = await landLayer(input, resolved, layer, heads.get(layer.branch) ?? "", {
        method,
        // Everything above the first was just pushed and retargeted by us.
        settling: index > 0,
      })
      if (landed.status === "blocked") return { ...landed, branch: layer.branch, merged }
      merged.push(landed.layer)

      const outcome = await settleRemainder(input, resolved, {
        landed: landed.layer,
        remaining: ordered.slice(index + 1),
        heads,
      })
      if (outcome.status === "conflict") {
        return { status: "conflict", branch: outcome.branch, worktree: outcome.worktree, merged }
      }
      if (outcome.status === "refused") {
        return { status: "restackRefused", result: outcome.result, merged }
      }
    } catch (error) {
      if (merged.length === 0) throw error
      return { status: "interrupted", branch: layer.branch, error, merged }
    }
  }

  return { status: "merged", merged }
}

type LandOutcome =
  | { status: "landed"; layer: MergedLayer }
  | { status: "blocked"; pullRequest: number | null; reason: MergeBlockReason; detail?: string }

async function landLayer(
  input: MergeStackInput,
  deps: MergeStackDeps,
  layer: StackLayer,
  head: string,
  { method, settling }: { method: ForgeMergeMethod; settling: boolean }
): Promise<LandOutcome> {
  const { adapter, repository, stack } = input
  for (let attempt = 1; ; attempt += 1) {
    const checked = await checkLayer(input, layer, head)
    if (checked.status === "ready") {
      const { pullRequest } = checked
      try {
        const { mergeSha } = await adapter.merge(repository, pullRequest.number, {
          headSha: head,
          baseBranch: stack.trunk,
          method,
        })
        return {
          status: "landed",
          layer: { branch: layer.branch, pullRequest: pullRequest.number, mergeSha, method },
        }
      } catch (error) {
        if (!(error instanceof ForgeMergeRefusedError)) throw error
        return {
          status: "blocked",
          pullRequest: pullRequest.number,
          reason: error.reason,
          detail: error.message,
        }
      }
    }
    const mayStillChange =
      checked.status === "blocked" &&
      (["headMoved", "baseMoved", "notMergeable"] as MergeBlockReason[]).includes(checked.reason)
    if (!settling || !mayStillChange || attempt >= SETTLE_ATTEMPTS) return checked
    await deps.sleep(SETTLE_DELAY_MS)
  }
}

async function checkLayer(
  { adapter, repository, stack }: MergeStackInput,
  layer: StackLayer,
  head: string
): Promise<LandOutcome | { status: "ready"; pullRequest: ForgePullRequest }> {
  const match = matchPullRequest(await adapter.listByBranch(repository, layer.branch), {
    baseBranch: stack.trunk,
    headSha: head,
  })
  if (match.kind === "none") {
    return { status: "blocked", pullRequest: null, reason: "noPullRequest" }
  }
  if (match.kind === "ambiguous") {
    return { status: "blocked", pullRequest: null, reason: "ambiguousPullRequest" }
  }
  const { pullRequest } = match
  const blocked = (reason: MergeBlockReason): LandOutcome => ({
    status: "blocked",
    pullRequest: pullRequest.number,
    reason,
  })
  if (pullRequest.baseBranch !== stack.trunk) return blocked("baseMoved")
  if (pullRequest.state === "merged") {
    if (!pullRequest.mergeSha) {
      throw new Error(`#${pullRequest.number} has landed, but not as which commit`)
    }
    return {
      status: "landed",
      layer: {
        branch: layer.branch,
        pullRequest: pullRequest.number,
        mergeSha: pullRequest.mergeSha,
      },
    }
  }
  if (pullRequest.headSha !== head) return blocked("headMoved")
  const observation = await adapter.observe(repository, pullRequest.number)
  const reason = mergeBlockReason(observation)
  if (reason) return blocked(reason)
  // The checks that passed have to be about this commit and this base.
  if (observation.headSha !== head) return blocked("headMoved")
  if (observation.baseBranch !== stack.trunk) return blocked("baseMoved")
  return { status: "ready", pullRequest }
}

type SettleOutcome =
  | { status: "ok" }
  | { status: "conflict"; branch: string; worktree: string }
  | { status: "refused"; result: RestackStackResult }

/**
 * Put the layers above a just-landed one on the trunk as it is now.
 *
 * The next layer's parent pointer becomes the trunk before the move, so that a
 * move which stops on a conflict is a stack on the trunk once it is continued.
 * When the move does not start at all the pointer goes back, because the layer
 * still carries what landed, and the next run has to see that.
 */
async function settleRemainder(
  input: MergeStackInput,
  deps: MergeStackDeps,
  {
    landed,
    remaining,
    heads,
  }: { landed: MergedLayer; remaining: StackLayer[]; heads: Map<string, string> }
): Promise<SettleOutcome> {
  const { repositoryRoot: root, trunk } = input.stack
  const [next] = remaining
  if (!next) {
    await deps.setParent(root, landed.branch, null)
    return { status: "ok" }
  }

  await deps.fetch(root, input.remote)
  await deps.setParent(root, next.branch, trunk)
  if (landed.method !== "merge") {
    let result: RestackStackResult
    try {
      result = await deps.restack({
        stack: { ...input.stack, layers: remaining.map((layer, order) => ({ ...layer, order })) },
        onto: landed.mergeSha,
        remote: input.remote,
      })
    } catch (error) {
      // The branches may have moved and only the push failed. Then the pointer
      // is right as it is.
      const [state] = await deps.validate(root, [next.branch]).catch(() => [])
      if (state?.head === heads.get(next.branch)) {
        await deps.setParent(root, next.branch, landed.branch)
      }
      throw error
    }
    if (result.status === "refused") {
      await deps.setParent(root, next.branch, landed.branch)
      return { status: "refused", result }
    }
    if (result.status === "conflict") {
      await deps.setParent(root, landed.branch, null)
      return { status: "conflict", branch: result.branch, worktree: result.worktree }
    }
    if (result.status === "restacked") {
      for (const update of result.updates) heads.set(update.branch, update.to)
    }
  }
  await deps.setParent(root, landed.branch, null)

  // Last, and only now: the branch on the remote is the restacked one, so the
  // pull request's diff is right the moment its base changes.
  const match = matchPullRequest(await input.adapter.listByBranch(input.repository, next.branch), {
    baseBranch: trunk,
    headSha: heads.get(next.branch),
  })
  if (
    match.kind === "found" &&
    match.pullRequest.state === "open" &&
    match.pullRequest.baseBranch !== trunk
  ) {
    await input.adapter.retarget(input.repository, match.pullRequest.number, trunk)
  }
  return { status: "ok" }
}
