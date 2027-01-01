/**
 * One source-control port (ADR-0227 §4).
 *
 * Callers that are not the Source Control panel — the changeset pipeline, the
 * Agent Team integration, a workflow node, a plugin host API — ask this for
 * snapshot, diff, history, blame, commit, merge and rollback instead of
 * reaching for `lib/git/commands` and the task-workspace client separately.
 * It is Git's: a system a plugin brings along is shown read only and has a
 * registry of its own (`provider-registry.ts`).
 *
 * Local and remote are not two backends. A `repo` here is whatever
 * `lib/git/commands` accepts — a local path or an opaque `git-workspace:`
 * target — and the routed transport sends the call to the host that owns the
 * checkout. So the same service works on the desktop, a paired phone and the
 * always-on host.
 */

import {
  gitBlame,
  gitBranches,
  gitCommit,
  gitCreateBranch,
  gitDiffFile,
  gitDiffRefsFile,
  gitDiffRefsFiles,
  gitDiscardAll,
  gitFileHistory,
  gitLog,
  gitMerge,
  gitMergeAbort,
  gitReadBlobAtRef,
  gitRevert,
  gitReset,
  gitStatus,
  type ReadBlobAtRefOptions,
} from "@/lib/git/commands"
import type {
  GitBlameLine,
  GitBranch,
  GitCommit,
  GitDiff,
  GitFileChange,
  GitStatus,
} from "@cognia/plugin-contract/types/git/index"

import { createScmHost, type ScmHost } from "./host"
import type { AgentChangeset, CaptureChangeset, IntegrationRun } from "./types"

export interface HistoryQuery {
  maxCount: number
  skip?: number
  /** Only commits that touched this repository-relative path. */
  path?: string
}

export interface SourceControlService {
  status(repo: string): Promise<GitStatus>
  branches(repo: string): Promise<GitBranch[]>
  /** Create `name` at `from` without checking it out. */
  createBranch(repo: string, name: string, from: string): Promise<void>
  /**
   * Working-tree diff of one file; `staged` compares HEAD to the index.
   * `origPath` is the path a renamed file came from: without it a rename reads
   * as a whole new file.
   */
  diffWorking(
    repo: string,
    path: string,
    staged: boolean,
    origPath?: string | null
  ): Promise<GitDiff>
  /** Files changed between two revisions (from their merge base). */
  diffRevisions(repo: string, base: string, target: string): Promise<GitFileChange[]>
  /** One file of {@link diffRevisions}; `origPath` as in {@link diffWorking}. */
  diffRevisionFile(
    repo: string,
    base: string,
    target: string,
    path: string,
    origPath?: string | null
  ): Promise<GitDiff>
  /** `options.requireText`: a present file that is not text throws instead of `null`. */
  readFileAt(
    repo: string,
    rev: string,
    path: string,
    options?: ReadBlobAtRefOptions
  ): Promise<string | null>
  history(repo: string, query: HistoryQuery): Promise<GitCommit[]>
  blame(repo: string, path: string, rev?: string): Promise<GitBlameLine[]>
  /** Commit the index; resolves to the new commit's SHA. */
  commit(
    repo: string,
    message: string,
    options?: { amend?: boolean; signoff?: boolean }
  ): Promise<string>
  merge(repo: string, branch: string): Promise<void>
  abortMerge(repo: string): Promise<void>
  /** Revert one commit with a new commit (the reviewable undo of a published change). */
  revert(repo: string, sha: string): Promise<void>
  /** Restore an owned, disposable verification checkout before the next profile. */
  resetVerificationCheckout?(repo: string, sha: string): Promise<void>
  /** Capture an agent's isolated workspace as an immutable, reviewable changeset. */
  snapshot(input: CaptureChangeset): Promise<AgentChangeset>
  /** Undo a published integration by compare-and-swap, or by revert once the target moved on. */
  rollback(integrationId: string): Promise<IntegrationRun>
  /** The changeset and integration queue host commands. */
  readonly changesets: ScmHost
}

/** The service over the transport-routed `lib/git/commands` wrappers. */
export function getSourceControlService(host: ScmHost = createScmHost()): SourceControlService {
  return {
    status: (repo) => gitStatus(repo),
    branches: (repo) => gitBranches(repo),
    createBranch: (repo, name, from) => gitCreateBranch(repo, name, false, from),
    diffWorking: (repo, path, staged, origPath) => gitDiffFile(repo, path, staged, { origPath }),
    diffRevisions: (repo, base, target) => gitDiffRefsFiles(repo, base, target),
    diffRevisionFile: (repo, base, target, path, origPath) =>
      gitDiffRefsFile(repo, base, target, path, undefined, origPath),
    readFileAt: (repo, rev, path, options) => gitReadBlobAtRef(repo, rev, path, undefined, options),
    history: (repo, query) =>
      query.path
        ? gitFileHistory(repo, query.path, query.maxCount, { skip: query.skip })
        : gitLog(repo, query.maxCount, query.skip ?? 0),
    blame: (repo, path, rev) => gitBlame(repo, path, rev),
    commit: (repo, message, options = {}) =>
      gitCommit(repo, message, options.amend ?? false, options.signoff ?? false),
    merge: (repo, branch) => gitMerge(repo, branch),
    abortMerge: (repo) => gitMergeAbort(repo),
    revert: (repo, sha) => gitRevert(repo, sha),
    resetVerificationCheckout: async (repo, sha) => {
      await gitReset(repo, "hard", sha)
      await gitDiscardAll(repo, true, { disposable: true })
    },
    snapshot: (input) => host.captureChangeset(input),
    rollback: (integrationId) => host.rollbackIntegration(integrationId),
    changesets: host,
  }
}
