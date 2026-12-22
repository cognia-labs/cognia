/**
 * A Squad run that serves a delivery (ADR-0264 §5).
 *
 * A delivery owns one isolated workspace: a Git worktree on its own branch,
 * on the delivery's Host. Every engine run of the delivery builds on it, and
 * the delivery captures it as one changeset once a run ends. A Squad fits
 * that by working from the delivery's worktree instead of the directory it
 * was configured with:
 *
 * - each teammate gets its own worktree, started from the delivery
 *   worktree's `HEAD` (whatever surface or trigger started the run);
 * - `merge-all` integrates the teammates' changesets through the host queue
 *   into the branch the delivery worktree is on (`target: "base"`), which
 *   moves that clean checkout forward with them;
 * - the Squad's own stacked GitHub delivery is off: the delivery publishes
 *   its changeset (ADR-0264 §6), so a stack would deliver the work twice;
 * - ultracode is off, because an ultracode run never integrates its
 *   teammates' worktrees unattended;
 * - every teammate runs on the Squad's own Host, where the worktree is.
 *
 * A delivery works in one repository: one changeset, one pull request. A
 * Squad that writes to several repositories, or to none, cannot serve one
 * and is refused rather than narrowed.
 *
 * The rewrite happens once, on the frozen run config (`executionConstraints`),
 * so a recovered run keeps it.
 */

import type { AgentTeamExecutionConstraints } from "@cognia/plugin-contract/types/agent/agent-team-runtime"
import type { CheckoutState } from "@/lib/scm/runtime"

/** Where a delivery's Squad run works: the delivery worktree's root on this Host. */
export interface SquadDelivery {
  workingDir: string
}

export type SquadDeliveryRefusal =
  /** The Squad writes to several repositories; a delivery works in one. */
  | "multiple_writable_repositories"
  /** The Squad names repositories but may write to none of them. */
  | "no_writable_repository"
  /** The delivery worktree is not on a branch, so `merge-all` has nowhere to land. */
  | "workspace_detached"
  /** The delivery worktree has uncommitted changes; the host queue refuses to land into it. */
  | "workspace_not_clean"

type FrozenTeamConfig = NonNullable<AgentTeamExecutionConstraints["teamConfig"]>

export type DeliveryRunTeamConfig =
  { ok: true; teamConfig: FrozenTeamConfig } | { ok: false; reason: SquadDeliveryRefusal }

/** The repositories a Squad's config names that it may write to. */
function writableRepositories(config: FrozenTeamConfig) {
  return (config.repositories ?? []).filter((repository) => repository.writable)
}

/**
 * Whether a Squad's own configuration lets it serve a delivery: it writes to
 * exactly one repository, or names none and works in a directory.
 */
export function squadDeliveryConfigRefusal(config: FrozenTeamConfig): SquadDeliveryRefusal | null {
  if (!config.repositories?.length) return null
  const writable = writableRepositories(config).length
  if (writable > 1) return "multiple_writable_repositories"
  if (writable === 0) return "no_writable_repository"
  return null
}

/**
 * The frozen team config of a delivery's Squad run: the Squad's own, with
 * its writable repository (or working directory) moved to the delivery
 * worktree, isolation forced to `merge-all` into that worktree's branch from
 * its `HEAD`, and stacked GitHub delivery off. Read-only repositories stay.
 */
export function deliveryRunTeamConfig(
  config: FrozenTeamConfig,
  delivery: SquadDelivery
): DeliveryRunTeamConfig {
  const workingDir = delivery.workingDir.trim()
  if (!workingDir) throw new Error("A delivery's Squad run needs the delivery worktree")
  const refusal = squadDeliveryConfigRefusal(config)
  if (refusal) return { ok: false, reason: refusal }
  const isolation = config.workspaceIsolation ?? {}
  const { githubDeliveryPolicy: _stacked, ...rest } = config
  return {
    ok: true,
    teamConfig: {
      ...rest,
      workingDir,
      ...(config.repositories?.length
        ? {
            repositories: config.repositories.map((repository) =>
              repository.writable ? { ...repository, path: workingDir } : repository
            ),
          }
        : {}),
      workspaceIsolation: {
        ...isolation,
        enabled: true,
        reconcile: "merge-all",
        baseRef: "HEAD",
        integration: { ...isolation.integration, target: "base" },
      },
    },
  }
}

/** One layer of a stack a run reworks. */
export interface SquadStackLayer {
  /** The repository binding the layer is in; `primary` for a Squad that names none. */
  repositoryId: string
  branch: string
}

/**
 * The frozen team config of a run that reworks one layer of a published
 * stack: teammates start at the layer's branch, `merge-all` lands their work
 * back on it, and nothing else is writable. Stacked delivery is off because
 * the layer already has its pull request; whoever started the run updates it.
 */
export function layerReworkTeamConfig(
  config: FrozenTeamConfig,
  layer: SquadStackLayer
): DeliveryRunTeamConfig {
  const repositories = config.repositories ?? []
  if (
    repositories.length > 0 &&
    !repositories.some((repository) => repository.id === layer.repositoryId && repository.writable)
  ) {
    return { ok: false, reason: "no_writable_repository" }
  }
  const isolation = config.workspaceIsolation ?? {}
  const { githubDeliveryPolicy: _stacked, ...rest } = config
  return {
    ok: true,
    teamConfig: {
      ...rest,
      ...(repositories.length > 0
        ? {
            repositories: repositories.map((repository) => ({
              ...repository,
              writable: repository.id === layer.repositoryId,
            })),
          }
        : {}),
      workspaceIsolation: {
        ...isolation,
        enabled: true,
        reconcile: "merge-all",
        baseRef: layer.branch,
        integration: { ...isolation.integration, target: "branch", branch: layer.branch },
      },
    },
  }
}

export interface CheckSquadDeliveryDeps {
  readWorktree: (workingDir: string) => Promise<CheckoutState>
}

async function defaultReadWorktree(workingDir: string): Promise<CheckoutState> {
  const { scmGitPortsFor } = await import("@/lib/scm/runtime")
  return scmGitPortsFor().checkoutState(workingDir)
}

/**
 * Refuse a delivery's Squad run before it starts when it could not land its
 * work: a Squad that does not write to exactly one repository, or a delivery
 * worktree that is detached or has uncommitted changes. The host queue would
 * refuse the integration at the end of the run otherwise, after all of it.
 */
export async function checkSquadDelivery(
  config: FrozenTeamConfig,
  delivery: SquadDelivery,
  deps: CheckSquadDeliveryDeps = { readWorktree: defaultReadWorktree }
): Promise<SquadDeliveryRefusal | null> {
  const refusal = squadDeliveryConfigRefusal(config)
  if (refusal) return refusal
  const worktree = await deps.readWorktree(delivery.workingDir)
  if (!worktree.branch) return "workspace_detached"
  if (!worktree.clean) return "workspace_not_clean"
  return null
}
