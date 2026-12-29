/**
 * Which of the Host's sandbox drivers runs a placed spawn (ADR-0221).
 *
 * A Host's driver status lists its provider set: the local driver as `local`,
 * every remote provider by id. The run's target picks among them:
 *
 * - `local`: the local driver, which must be able to run it.
 * - `provider`: exactly that remote provider. It must exist, answer, offer the
 *   tier, and be able to pull the image.
 * - `auto`: the local driver when it can run the spec, else the Host's default
 *   remote provider when that one can. When both can (ADR-0269 C7), the one
 *   with room for the start now: the default remote only when the local ledger
 *   is full and the remote one has room, so a start that fits nowhere waits on
 *   the local driver. A member that reports no ledger is not known to have
 *   room, and is never preferred for it.
 *
 * A named place is never swapped for another, for a fault or for capacity: a
 * run waits where it was sent, or stops with the reason.
 *
 * Pure: the driver status is read by the caller, so the whole decision is a
 * table test.
 */

import type { DriverStatus } from "@/lib/project-environment/environment-client"
import type { EnvironmentRefusalCode } from "@/lib/project-environment/resolve-environment-spec"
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

/** Why a driver cannot run a spec. */
export type DriverProblem =
  /** The Host has no such driver. */
  | "missing"
  | "unreachable"
  /** It does not offer the isolation tier. */
  | "tier"
  /** It cannot pull the image, which only its Host has. */
  | "image"

export type SandboxTargetChoice =
  /** The local driver: the placement names no provider. */
  | { kind: "local"; reason: "requested" | "attests-tier" }
  /**
   * A remote provider: the placement names it and carries a workspace.
   * `local-full`: `auto` would have run it locally, where it would wait.
   */
  | {
      kind: "remote"
      providerId: string
      reason: "requested" | "default-provider" | "local-full"
    }
  /** Nothing the target allows can run it. */
  | {
      kind: "unavailable"
      code: SandboxTargetProblem
      detail: Record<string, string>
    }

export type SandboxTargetProblem = Extract<
  EnvironmentRefusalCode,
  | "local_container_unavailable"
  | "sandbox_provider_unknown"
  | "sandbox_provider_unavailable"
  | "sandbox_image_not_remote"
  | "sandbox_task_shell_remote_unsupported"
>

/** The Host's drivers. One that lists none has only its local driver. */
export function sandboxDrivers(
  status: Pick<DriverStatus, "driver" | "reachable" | "availableTiers" | "providers">
): readonly SandboxProviderView[] {
  if (status.providers?.length) return status.providers
  return [
    {
      id: LOCAL_SANDBOX_PROVIDER_ID,
      driver: status.driver,
      remote: false,
      isDefault: false,
      reachable: status.reachable,
      availableTiers: status.availableTiers,
    },
  ]
}

function driverProblem(
  driver: SandboxProviderView | undefined,
  minimum: IsolationTier,
  builtImage: boolean
): DriverProblem | undefined {
  if (!driver) return "missing"
  if (driver.remote && builtImage) return "image"
  if (!driver.reachable) return "unreachable"
  return driver.availableTiers.some((tier) => isolationTierMeets(tier, minimum))
    ? undefined
    : "tier"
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
  target: SandboxTarget
  /** {@link sandboxDrivers} of the Host. */
  drivers: readonly SandboxProviderView[]
  minimum: IsolationTier
  /** The Host built the image itself (`SpecImage.kind` is `build`). */
  builtImage?: boolean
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
  const { target, drivers, minimum, builtImage = false, localOnly = false } = input
  const local = drivers.find((driver) => driver.id === LOCAL_SANDBOX_PROVIDER_ID)
  const localProblem = driverProblem(local, minimum, builtImage)

  if (target.kind === "provider") {
    const named = drivers.find((driver) => driver.id === target.providerId && driver.remote)
    const detail = { providerId: target.providerId, provider: named?.label ?? target.providerId }
    if (named && localOnly) {
      return { kind: "unavailable", code: "sandbox_task_shell_remote_unsupported", detail }
    }
    const problem = driverProblem(named, minimum, builtImage)
    if (!problem) return { kind: "remote", providerId: target.providerId, reason: "requested" }
    if (problem === "missing") {
      return { kind: "unavailable", code: "sandbox_provider_unknown", detail }
    }
    if (problem === "image") {
      return { kind: "unavailable", code: "sandbox_image_not_remote", detail }
    }
    return {
      kind: "unavailable",
      code: "sandbox_provider_unavailable",
      detail: { ...detail, reason: problem, tier: minimum },
    }
  }

  if (target.kind === "local" || localOnly) {
    return localProblem
      ? {
          kind: "unavailable",
          code: "local_container_unavailable",
          detail: { reason: localProblem, tier: minimum },
        }
      : { kind: "local", reason: target.kind === "local" ? "requested" : "attests-tier" }
  }

  const remote = drivers.find((driver) => driver.remote && driver.isDefault)
  const remoteProblem = driverProblem(remote, minimum, builtImage)
  if (!localProblem) {
    const localIsFull =
      remote &&
      !remoteProblem &&
      input.demand &&
      startFitsNow(local!.capacity, input.demand) === false &&
      startFitsNow(remote.capacity, input.demand) === true
    return localIsFull
      ? { kind: "remote", providerId: remote.id, reason: "local-full" }
      : { kind: "local", reason: "attests-tier" }
  }
  if (remote && !remoteProblem) {
    return { kind: "remote", providerId: remote.id, reason: "default-provider" }
  }
  return {
    kind: "unavailable",
    code: "sandbox_provider_unavailable",
    detail: {
      reason: "none",
      local: localProblem,
      remote: remoteProblem!,
      provider: remote ? (remote.label ?? remote.id) : "",
      tier: minimum,
    },
  }
}
