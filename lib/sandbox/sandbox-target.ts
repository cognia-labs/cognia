/**
 * Which of the Host's sandbox drivers runs a placed spawn (ADR-0221).
 *
 * A Host's driver status lists its provider set — the local driver as
 * `local`, every remote provider by id. A project's `runtime.target` picks
 * among them:
 *
 * - `local`: the local driver, which must exist.
 * - `provider`: exactly that remote provider. An id the Host does not have
 *   is refused rather than run somewhere the project did not name.
 * - `auto` (or absent): the local driver when it attests the spec's minimum
 *   tier, else the Host's default remote provider when that one does. When
 *   both do (ADR-0269 C7), the one with room for the start now: the default
 *   remote only when the local ledger is full and the remote one has room,
 *   so a start that fits nowhere waits on the local driver, the member it
 *   would have run on before capacity was known. A member that reports no
 *   ledger is not known to have room, and is never preferred for it.
 *
 * A Host that lists no providers has only its local driver (every Host
 * before ADR-0221), so `auto` and `local` place there exactly as before and
 * a named provider is refused.
 *
 * Explicit targets are never moved for capacity: they wait where they were
 * sent.
 *
 * Pure: the driver status is read by the caller, so the whole decision is a
 * table test.
 */

import type { ExecutionOrigin } from "@/types/execution/origin"
import type { SandboxTarget } from "@cognia/plugin-contract/types/project-environment"
import {
  isolationTierMeets,
  LOCAL_SANDBOX_PROVIDER_ID,
  type IsolationTier,
} from "@cognia/plugin-contract/types/sandbox/environment-spec"
import type {
  SandboxCapacityResources,
  SandboxCapacityView,
  SandboxProviderView,
} from "@/types/sandbox/remote-sandboxes"

export type SandboxTargetChoice =
  /** The local driver: the placement names no provider. */
  | { kind: "local"; reason: "only-driver" | "requested" | "attests-tier" }
  /**
   * A remote provider: the placement names it and carries a workspace.
   * `local-full`: `auto` would have run it locally, where it would wait.
   */
  | {
      kind: "remote"
      providerId: string
      reason: "requested" | "default-provider" | "local-full"
    }
  /**
   * Nothing on this Host can run it. `sandbox_provider_unknown` is a
   * configuration answer (refused); `sandbox_provider_unavailable` is the
   * infrastructure's (the fault rule decides).
   */
  | {
      kind: "unavailable"
      code:
        | "sandbox_provider_unknown"
        | "sandbox_provider_unavailable"
        | "sandbox_task_shell_remote_unsupported"
      detail: Record<string, string>
    }

function attests(provider: SandboxProviderView, minimum: IsolationTier): boolean {
  return (
    provider.reachable && provider.availableTiers.some((tier) => isolationTierMeets(tier, minimum))
  )
}

/** What one start asks a ledger for, and the band it waits in (ADR-0269). */
export interface SandboxStartDemand {
  resources: SandboxCapacityResources
  origin: ExecutionOrigin
}

const DIMENSIONS = [
  "cpuMillis",
  "memoryMib",
  "ephemeralStorageMib",
  "volumeMib",
  "instances",
] as const satisfies readonly (keyof SandboxCapacityResources)[]

/**
 * Whether `capacity` grants `demand` without waiting, by the ledger's own
 * rule (`State::blocking` in `crates/cognia-sandbox-pool/src/capacity.rs`):
 * room in every budgeted dimension, a derived start's room excluding the
 * person's share, and no start waiting that it might queue behind. That last
 * part is conservative: a waiting person holds back every start, and any
 * waiting derived start is counted against a derived one, though fair order
 * could still admit it first. `undefined` when the member reports no ledger.
 */
export function startFitsNow(
  capacity: SandboxCapacityView | undefined,
  demand: SandboxStartDemand
): boolean | undefined {
  if (!capacity) return undefined
  const queued =
    demand.origin === "person"
      ? capacity.waitingPerson
      : capacity.waitingPerson + capacity.waitingDerived
  if (queued > 0) return false
  return DIMENSIONS.every((dimension) => {
    const limit = capacity.budget[dimension]
    if (limit === null) return true
    const cap = demand.origin === "person" ? limit : limit - capacity.reserved[dimension]
    return capacity.held[dimension] + demand.resources[dimension] <= cap
  })
}

export function chooseSandboxTarget(input: {
  target: SandboxTarget | undefined
  providers: readonly SandboxProviderView[]
  minimum: IsolationTier
  /**
   * The work runs only on the local driver (the container shell tier: no
   * remote provider runs task shell commands). `auto` never picks a remote
   * provider for it, and a target naming one is refused here, before anything
   * is prepared, instead of by the Host on the first command.
   */
  localOnly?: boolean
  /**
   * What the start asks for, so `auto` can prefer a member with room now.
   * Absent: capacity plays no part in the choice.
   */
  demand?: SandboxStartDemand
}): SandboxTargetChoice {
  const { providers, minimum, localOnly = false } = input
  const target = input.target ?? { kind: "auto" }
  const local = providers.find((provider) => provider.id === LOCAL_SANDBOX_PROVIDER_ID)

  if (providers.length === 0) {
    if (target.kind === "provider") {
      return {
        kind: "unavailable",
        code: "sandbox_provider_unknown",
        detail: { providerId: target.providerId },
      }
    }
    return { kind: "local", reason: "only-driver" }
  }

  switch (target.kind) {
    case "local":
      return local
        ? { kind: "local", reason: "requested" }
        : {
            kind: "unavailable",
            code: "sandbox_provider_unknown",
            detail: { providerId: LOCAL_SANDBOX_PROVIDER_ID },
          }
    case "provider": {
      const named = providers.find(
        (provider) => provider.id === target.providerId && provider.remote
      )
      if (named && localOnly) {
        return {
          kind: "unavailable",
          code: "sandbox_task_shell_remote_unsupported",
          detail: { reason: "remote_target", providerId: named.id },
        }
      }
      return named
        ? { kind: "remote", providerId: named.id, reason: "requested" }
        : {
            kind: "unavailable",
            code: "sandbox_provider_unknown",
            detail: { providerId: target.providerId },
          }
    }
    case "auto": {
      const fallback = providers.find((provider) => provider.remote && provider.isDefault)
      const remote = !localOnly && fallback && attests(fallback, minimum) ? fallback : undefined
      if (local && attests(local, minimum)) {
        if (
          remote &&
          input.demand &&
          startFitsNow(local.capacity, input.demand) === false &&
          startFitsNow(remote.capacity, input.demand) === true
        ) {
          return { kind: "remote", providerId: remote.id, reason: "local-full" }
        }
        return { kind: "local", reason: "attests-tier" }
      }
      if (localOnly) {
        return {
          kind: "unavailable",
          code: "sandbox_task_shell_remote_unsupported",
          detail: { reason: "local_tier", tier: minimum },
        }
      }
      if (remote) {
        return { kind: "remote", providerId: remote.id, reason: "default-provider" }
      }
      return {
        kind: "unavailable",
        code: "sandbox_provider_unavailable",
        detail: { tier: minimum },
      }
    }
  }
}
