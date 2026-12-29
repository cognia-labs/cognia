/**
 * What the next run in an environment would do, worked out by the Host that
 * would run it (ADR-0281 §8).
 *
 * This is the decision a run takes (`prepareRunEnvironment`), asked for every
 * place at once and with settings that may not be saved yet, so the settings
 * page and a conversation cannot disagree with the run they describe. It
 * registers nothing. What a run really got is its Host's report
 * (`./placement-report.ts`), which wins over any forecast.
 */

import {
  decideRunPlace,
  FOLLOWS_HOST,
  type RunHost,
  type RunPlaceInput,
} from "@/lib/project-environment/runtime-selection"
import type { ResolutionNotice } from "@/lib/project-environment/resolve-environment-spec"
import type {
  ProjectEnvironmentRun,
  RunTarget,
} from "@cognia/plugin-contract/types/project-environment"
import type {
  EgressTier,
  EnvironmentSource,
  IsolationTier,
} from "@cognia/plugin-contract/types/sandbox/environment-spec"

import type { PlacedTarget, SandboxPlacementOutcome } from "./environment-placement"
import {
  prepareRunEnvironment,
  type RunEnvironmentRequest,
  type RunEnvironmentSources,
} from "./run-environment"
import type { RunResult, SandboxInstances } from "./run-result"
import { sandboxDrivers } from "./sandbox-target"
import { holdPersonSpawn } from "./spawn-placement-registry"

/** A sandbox a run would get: what a person reads about it, and no more of its spec. */
export interface SandboxForecast {
  kind: "placed"
  /** Absent when the Host could not read which drivers it has. */
  target?: PlacedTarget
  /** The remote provider's name. */
  provider?: string
  tier: IsolationTier
  /** `null`: built on the Host from the repository's declaration. */
  image: string | null
  imageFrom: EnvironmentSource["kind"]
  size: string
  network: EgressTier
  /** Tells whether a sandbox that runs now has the same settings. */
  specDigest: string
  notices: ResolutionNotice[]
}

export type RunForecast =
  | Exclude<SandboxPlacementOutcome, { kind: "placed" }>
  | SandboxForecast
  /** The Host could not work it out. A run would end with the same error. */
  | { kind: "failed"; message: string }

export type SetupStatus = Pick<
  ProjectEnvironmentRun,
  "status" | "startedAt" | "completedAt" | "error" | "notices"
>

export interface EnvironmentForecast {
  host: RunHost
  /** An external agent that a person starts. */
  next: RunForecast
  /** One that nobody watches (a schedule, a Bot), when that ends differently. */
  unattended?: RunForecast
  /**
   * The built-in agent's own commands on an always-on Host. Elsewhere the
   * conversation's sandbox setting decides about them (ADR-0028).
   */
  tools?: RunForecast
  /** For settings being edited: what each run target would do with the rest of them. */
  places?: { target: RunTarget; forecast: RunForecast }[]
  /** For settings being edited: the project's sandboxes that run now. */
  instances?: SandboxInstances
  /** For settings being edited: the last setup this Host did itself in the folder. */
  setup?: SetupStatus
  /** For a conversation's external agent: what its last run got. */
  last?: RunResult
}

export type ForecastRequest = Pick<
  RunEnvironmentRequest,
  "environment" | "project" | "executionRoot"
> & {
  /** Absent for work that belongs to no project. */
  projectId?: string
  /** Settings as they are being edited, in place of the stored ones. */
  draft?: RunPlaceInput
}

export async function forecastRun(
  request: ForecastRequest,
  sources: RunEnvironmentSources
): Promise<EnvironmentForecast> {
  const { projectId, draft, ...rest } = request
  const from = readOnce(sources)
  const host = await from.host(from.catalog)
  if (!projectId) {
    return {
      host,
      next: host.multiTenant
        ? { kind: "refused", code: "org_host_process_forbidden", notices: [] }
        : { kind: "off" },
    }
  }

  const ask = async (
    how: Partial<RunEnvironmentRequest>,
    settings: RunPlaceInput | undefined = draft
  ): Promise<RunForecast> => {
    try {
      const outcome = await prepareRunEnvironment(
        { ...rest, projectId, agentId: "forecast", surface: "interactive", ...how },
        settings ? { ...from, selection: async () => settings } : from
      )
      return outcome.kind === "placed" ? await described(outcome, from) : outcome
    } catch (error) {
      return { kind: "failed", message: error instanceof Error ? error.message : String(error) }
    }
  }

  const tools = async (): Promise<RunForecast> => {
    const settings =
      draft ?? (await from.selection(projectId, request.environment).catch(() => undefined))
    return settings && decideRunPlace(settings, host).kind === "process"
      ? { kind: "off" }
      : ask({ requiresLocalDriver: true, surface: "unattended" })
  }
  const places = async (edited: RunPlaceInput) => {
    const runtime = edited.runtime ?? FOLLOWS_HOST
    return Promise.all(
      (await targetsOf(runtime.target, from)).map(async (target) => ({
        target,
        forecast: await ask({}, { ...edited, runtime: { ...runtime, target } }),
      }))
    )
  }

  // A person's start may use the room that is kept for one (ADR-0269).
  const release = holdPersonSpawn("forecast")
  try {
    const [next, unattended, ownTools, allPlaces] = await Promise.all([
      ask({}),
      ask({ agentId: "forecast-unattended", surface: "unattended" }),
      host.alwaysOn ? tools() : undefined,
      draft && places(draft),
    ])
    return {
      host,
      next,
      ...(JSON.stringify(unattended) === JSON.stringify(next) ? {} : { unattended }),
      ...(ownTools && { tools: ownTools }),
      ...(allPlaces && { places: allPlaces }),
    }
  } finally {
    release()
  }
}

/** Every run target this Host has, and the one being edited even if it is gone. */
async function targetsOf(
  edited: RunTarget,
  from: Pick<RunEnvironmentSources, "driverStatus">
): Promise<RunTarget[]> {
  const status = await from.driverStatus?.().catch(() => undefined)
  const providers = new Set(
    (status ? sandboxDrivers(status) : []).filter((driver) => driver.remote).map(({ id }) => id)
  )
  if (edited.kind === "provider") providers.add(edited.providerId)
  return [
    { kind: "follow" },
    { kind: "auto" },
    { kind: "local" },
    ...[...providers].map((providerId) => ({ kind: "provider" as const, providerId })),
    { kind: "process" },
  ]
}

async function described(
  { placement, target, notices }: Extract<SandboxPlacementOutcome, { kind: "placed" }>,
  from: Pick<RunEnvironmentSources, "catalog" | "driverStatus">
): Promise<SandboxForecast> {
  const { spec } = placement
  const { image } = spec
  const [catalog, status] = await Promise.all([
    from.catalog(),
    from.driverStatus?.().catch(() => undefined),
  ])
  const provider =
    target?.kind === "remote" && status
      ? sandboxDrivers(status).find((driver) => driver.id === target.providerId)
      : undefined
  return {
    kind: "placed",
    ...(target && { target }),
    ...(target?.kind === "remote" && { provider: provider?.label ?? target.providerId }),
    tier: spec.isolation.minimum,
    image:
      image.kind === "build"
        ? null
        : (catalog.entries.find((entry) => entry.id === image.catalogEntryId)?.label ??
          `${image.registry}/${image.repository}`),
    imageFrom: spec.source.kind,
    size:
      catalog.sizeClasses.find((size) => size.id === spec.sizeClassId)?.label ?? spec.sizeClassId,
    network: spec.egress.tier,
    specDigest: spec.specDigest,
    notices,
  }
}

/** One forecast asks about one run in one folder, so each source has one answer. */
function readOnce(sources: RunEnvironmentSources): RunEnvironmentSources {
  const once = <A extends unknown[], R>(read: (...args: A) => Promise<R>) => {
    let known: Promise<R> | undefined
    return (...args: A) => (known ??= read(...args))
  }
  return Object.fromEntries(
    Object.entries(sources).map(([name, read]) => [name, read && once(read as never)])
  ) as unknown as RunEnvironmentSources
}
