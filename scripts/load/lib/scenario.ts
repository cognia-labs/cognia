/**
 * Reads open-arrival load scenarios and provider profiles (ADR-0259 §9).
 *
 * The JSON Schemas under `protocol/load/` are the contract. This module
 * validates against them with ajv, then makes the checks a schema cannot
 * express: unique stage, sender group and toxic names, toxics that name
 * existing stages, fault shares that sum to at most 1, ascending
 * non-overlapping profile buckets, and a provider profile that exists. The
 * gateway bench's reader (`crates/cognia-gateway/benches/support/load_contract.rs`)
 * makes the same checks.
 */
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import Ajv2020 from "ajv/dist/2020.js"

export const PROTOCOL_LOAD_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../protocol/load"
)

export type ArrivalProcess = "constant" | "poisson"

export interface Stage {
  name: string
  durationMs: number
  ratePerSecond: number
  rampFromPerSecond?: number
  judged: boolean
}

export interface ProviderFaults {
  rateLimitShare: number
  serverErrorShare: number
  cutShare: number
  stallShare: number
  retryAfterSeconds: number
}

export interface GatewayRequestWorkload {
  kind: "gateway-request"
  path: "buffered-openai" | "streaming-openai" | "streaming-translated-anthropic"
  requestBytes: number
  maxTokens: number
  gateway: {
    rateLimitPerMin: number
    maxConcurrentPerKey: number
    maxConcurrentPerUpstreamKey: number
    concurrencyWaitMs: number
  }
}

export interface SenderGroup {
  group: string
  count: number
  weight: number
}

/** Chat turns paired devices send to a Host (scripts/load/host-capacity/). */
export interface HostChatTurnWorkload {
  kind: "host-chat-turn"
  mode: "owner" | "persons"
  conversation: "per-turn" | "per-sender"
  promptBytes: number
  model: { provider: string; model: string }
  senders: SenderGroup[]
}

export type Workload = GatewayRequestWorkload | HostChatTurnWorkload

interface ToxicBase {
  name: string
  /** upstream: runner to Host; downstream: Host to runner. */
  stream: "upstream" | "downstream"
  /** The share of connections it acts on, (0, 1]. */
  toxicity: number
  /** Stage names it acts in; absent means every stage. */
  stages?: string[]
}

/** One Toxiproxy toxic on the runner's link to the Host (ADR-0259 §11). */
export type Toxic =
  | (ToxicBase & { kind: "latency"; latencyMs: number; jitterMs: number })
  | (ToxicBase & { kind: "bandwidth"; rateKBps: number })
  | (ToxicBase & { kind: "reset"; afterMs: number })
  | (ToxicBase & { kind: "timeout"; afterMs: number })

export interface NetworkProfile {
  toxics: Toxic[]
}

export interface Scenario {
  name: string
  description: string
  seed: number
  arrival: { process: ArrivalProcess }
  maxInFlight: number
  requestTimeoutMs: number
  validity: { maxDroppedShare: number; maxSendLagP99Ms: number }
  goodput: { maxFirstTextMs: number; maxCompletionMs: number }
  provider: { profile: string; faults: ProviderFaults }
  workload: Workload
  stages: Stage[]
  /** Host scenarios only: the weak network between the runner and the Host. */
  network?: NetworkProfile
}

export interface DistributionBucket {
  lower: number
  upper: number
  count: number
}

export interface ProviderProfile {
  name: string
  source:
    | { kind: "synthetic"; note: string }
    | { kind: "calibrated"; endpoint: string; model: string; turns: number; measuredAt: string }
  firstTokenUs: { buckets: DistributionBucket[] }
  interTokenUs: { buckets: DistributionBucket[] }
  outputTokens: { buckets: DistributionBucket[] }
}

export class LoadContractError extends Error {
  readonly source: string
  readonly problems: string[]

  constructor(source: string, problems: string[]) {
    super(`${source}: ${problems.join("; ")}`)
    this.name = "LoadContractError"
    this.source = source
    this.problems = problems
  }
}

function readSchema(name: string): object {
  return JSON.parse(readFileSync(path.join(PROTOCOL_LOAD_DIR, name), "utf8")) as object
}

/** RFC 3339 date-time, the only format the load schemas use. */
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

const ajv = new Ajv2020({ allErrors: true, strict: true })
ajv.addFormat(
  "date-time",
  (value: string) => RFC3339.test(value) && !Number.isNaN(Date.parse(value))
)
const validateScenarioShape = ajv.compile(readSchema("scenario.schema.json"))
const validateProfileShape = ajv.compile(readSchema("provider-profile.schema.json"))
/** Validates a runner's report; exported for the runners' own tests. */
export const validateReportShape = ajv.compile(readSchema("report.schema.json"))

function shapeProblems(errors: typeof validateScenarioShape.errors): string[] {
  return (errors ?? []).map(
    (error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`
  )
}

/** The checks the scenario schema cannot express. */
export function scenarioProblems(scenario: Scenario): string[] {
  const problems: string[] = []
  const seen = new Set<string>()
  for (const stage of scenario.stages) {
    if (seen.has(stage.name)) problems.push(`stage "${stage.name}" is named twice`)
    seen.add(stage.name)
  }
  const { rateLimitShare, serverErrorShare, cutShare, stallShare } = scenario.provider.faults
  const faultShare = rateLimitShare + serverErrorShare + cutShare + stallShare
  if (faultShare > 1 + 1e-9) problems.push(`fault shares sum to ${faultShare}, more than 1`)
  if (!scenario.stages.some((stage) => stage.judged)) problems.push("no stage is judged")
  if (scenario.workload.kind === "host-chat-turn") {
    const groups = new Set<string>()
    for (const sender of scenario.workload.senders) {
      if (groups.has(sender.group)) problems.push(`sender group "${sender.group}" is named twice`)
      groups.add(sender.group)
    }
  }
  if (scenario.network) {
    const toxics = new Set<string>()
    for (const toxic of scenario.network.toxics) {
      if (toxics.has(toxic.name)) problems.push(`toxic "${toxic.name}" is named twice`)
      toxics.add(toxic.name)
      for (const stage of toxic.stages ?? []) {
        if (!seen.has(stage)) problems.push(`toxic "${toxic.name}" names no stage "${stage}"`)
      }
    }
  }
  return problems
}

/** The checks the profile schema cannot express. */
export function profileProblems(profile: ProviderProfile): string[] {
  const problems: string[] = []
  for (const field of ["firstTokenUs", "interTokenUs", "outputTokens"] as const) {
    let previousUpper = 0
    for (const [index, bucket] of profile[field].buckets.entries()) {
      if (bucket.upper <= bucket.lower) {
        problems.push(`${field}.buckets[${index}] has upper ≤ lower`)
      }
      if (bucket.lower < previousUpper) {
        problems.push(`${field}.buckets[${index}] overlaps or precedes the bucket before it`)
      }
      previousUpper = bucket.upper
    }
  }
  return problems
}

export function parseScenario(value: unknown, source = "scenario"): Scenario {
  if (!validateScenarioShape(value)) {
    throw new LoadContractError(source, shapeProblems(validateScenarioShape.errors))
  }
  const scenario = value as Scenario
  const problems = scenarioProblems(scenario)
  if (problems.length > 0) throw new LoadContractError(source, problems)
  return scenario
}

export function parseProviderProfile(value: unknown, source = "provider profile"): ProviderProfile {
  if (!validateProfileShape(value)) {
    throw new LoadContractError(source, shapeProblems(validateProfileShape.errors))
  }
  const profile = value as ProviderProfile
  const problems = profileProblems(profile)
  if (problems.length > 0) throw new LoadContractError(source, problems)
  return profile
}

export interface LoadedScenario {
  scenario: Scenario
  profile: ProviderProfile
  /** The scenario file's bytes, for the report's digest. */
  bytes: Buffer
}

/** Reads a scenario file and the provider profile it names, both validated. */
export function loadScenario(file: string, protocolDir = PROTOCOL_LOAD_DIR): LoadedScenario {
  const bytes = readFileSync(file)
  const scenario = parseScenario(JSON.parse(bytes.toString("utf8")), file)
  const profileFile = path.join(
    protocolDir,
    "provider-profiles",
    `${scenario.provider.profile}.json`
  )
  let raw: string
  try {
    raw = readFileSync(profileFile, "utf8")
  } catch {
    throw new LoadContractError(file, [
      `provider profile "${scenario.provider.profile}" does not exist`,
    ])
  }
  const profile = parseProviderProfile(JSON.parse(raw), profileFile)
  if (profile.name !== scenario.provider.profile) {
    throw new LoadContractError(profileFile, [
      `names itself "${profile.name}", not "${scenario.provider.profile}"`,
    ])
  }
  return { scenario, profile, bytes }
}
