/**
 * An in-memory forge.
 *
 * Not a mock of GitHub — a second implementation. It is what the publish and
 * merge tests run against, and its existence is the check that the engine
 * contains no GitHub: anything the engine needs that this cannot provide is a
 * leak of one forge's shape into the shared layer.
 *
 * It models the parts that actually change behaviour — a pull request has a
 * base branch that retargeting moves, merging is refused unless the
 * observation allows it, and native stack registration can be turned off — and
 * nothing else.
 */

import {
  ForgeMergeRefusedError,
  type CreatePullRequestInput,
  type ForgeMergeMethod,
  type ForgeMergeTarget,
  type ForgeObservation,
  type ForgePullRequest,
  type ForgeStackAdapter,
  type ForgeStackCapabilities,
} from "./types"

export interface FakeForgeOptions {
  capabilities?: Partial<ForgeStackCapabilities>
  /** Per-branch observation. Anything absent is passing, approved, mergeable. */
  observations?: Record<string, Partial<ForgeObservation>>
}

export interface FakeForge extends ForgeStackAdapter {
  readonly pullRequests: Map<number, ForgePullRequest & { branch: string; repository: string }>
  readonly merged: Array<{ pullRequest: number; method: ForgeMergeMethod }>
  readonly comments: Array<{ pullRequest: number; body: string }>
  readonly registered: Array<{ repository: string; pullRequests: number[] }>
  /** What a push does to the branch's open pull request. */
  setHead(branch: string, headSha: string): void
  /** Change what an observation reports, mid-test. */
  setObservation(branch: string, observation: Partial<ForgeObservation>): void
}

const HEALTHY: Omit<ForgeObservation, "headSha" | "baseBranch"> = {
  ci: "passing",
  review: "approved",
  mergeable: true,
  conflict: false,
  merged: false,
}

export function createFakeForge(options: FakeForgeOptions = {}): FakeForge {
  const capabilities: ForgeStackCapabilities = {
    nativeStacks: true,
    canPushToTarget: true,
    allowedMergeMethods: ["squash", "rebase", "merge"],
    ...options.capabilities,
  }
  const observations = new Map<string, Partial<ForgeObservation>>(
    Object.entries(options.observations ?? {})
  )
  const pullRequests = new Map<number, ForgePullRequest & { branch: string; repository: string }>()
  const merged: Array<{ pullRequest: number; method: ForgeMergeMethod }> = []
  const comments: Array<{ pullRequest: number; body: string }> = []
  const registered: Array<{ repository: string; pullRequests: number[] }> = []
  let nextNumber = 1

  const find = (pullRequest: number) => {
    const found = pullRequests.get(pullRequest)
    if (!found) throw new Error(`fake forge: no pull request ${pullRequest}`)
    return found
  }

  return {
    id: "fake",
    pullRequests,
    merged,
    comments,
    registered,
    setObservation(branch, observation) {
      observations.set(branch, { ...observations.get(branch), ...observation })
    },
    setHead(branch, headSha) {
      for (const entry of pullRequests.values()) {
        if (entry.branch === branch && entry.state === "open") entry.headSha = headSha
      }
    },
    async capabilities() {
      return capabilities
    },
    async listByBranch(repository, branch) {
      return [...pullRequests.values()]
        .filter((entry) => entry.repository === repository && entry.branch === branch)
        .reverse()
        .map((entry) => ({ ...entry }))
    },
    async createPullRequest(input: CreatePullRequestInput) {
      const number = nextNumber++
      const created: ForgePullRequest & { branch: string; repository: string } = {
        number,
        url: `https://fake/${input.repository}/pull/${number}`,
        baseBranch: input.baseBranch,
        headSha: `${input.branch}-sha`,
        state: "open",
        branch: input.branch,
        repository: input.repository,
      }
      pullRequests.set(number, created)
      return { ...created }
    },
    async retarget(_repository, pullRequest, baseBranch) {
      find(pullRequest).baseBranch = baseBranch
    },
    async observe(_repository, pullRequest) {
      const entry = find(pullRequest)
      return {
        ...HEALTHY,
        headSha: entry.headSha,
        baseBranch: entry.baseBranch,
        merged: entry.state === "merged",
        ...observations.get(entry.branch),
      }
    },
    async merge(_repository, pullRequest, target: ForgeMergeTarget) {
      const entry = find(pullRequest)
      if (entry.headSha !== target.headSha) {
        throw new ForgeMergeRefusedError("headMoved", "the head moved")
      }
      if (entry.baseBranch !== target.baseBranch) {
        throw new ForgeMergeRefusedError("baseMoved", "the base moved")
      }
      merged.push({ pullRequest, method: target.method })
      entry.state = "merged"
      entry.mergeSha = `merge-of-${pullRequest}`
      return { mergeSha: entry.mergeSha }
    },
    async comment(_repository, pullRequest, body) {
      find(pullRequest)
      comments.push({ pullRequest, body })
    },
    ...(capabilities.nativeStacks
      ? {
          async registerStack(repository: string, numbers: number[]) {
            registered.push({ repository, pullRequests: [...numbers] })
            const id = `stack-${registered.length}`
            for (const number of numbers) find(number).nativeStackId = id
            return id
          },
        }
      : {}),
  }
}
