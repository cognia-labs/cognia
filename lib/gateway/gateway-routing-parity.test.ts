/**
 * The app's side of `protocol/gateway-routing-fixtures.json`. The Rust side is
 * `plans_every_shared_case_like_the_app` in
 * `crates/cognia-gateway/src/route_planner.rs`.
 *
 * Settings, requests and expected orders in that file are written by hand. The
 * snapshots and the prompt numbers follow from the app's code. After a change
 * to either, refresh them with
 * `UPDATE_GATEWAY_FIXTURES=1 pnpm test -- lib/gateway/gateway-routing-parity.test.ts`
 * and run the Rust test.
 */

import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

import type { AppSettings } from "@cognia/agent-config-types"
import { buildRoutingEngine } from "@cognia/provider-routing/build-preview-engine"
import { classifyRoutingTask, scoreDifficulty } from "@cognia/provider-routing/difficulty-router"
import {
  resetProviderRoutingRuntimeAdaptersForTesting,
  setProviderRoutingRuntimeAdapters,
} from "@cognia/provider-routing/runtime-adapters"
import type { CustomProviderSettings } from "@cognia/provider-types/provider"
import {
  EMPTY_PROVIDER_HEALTH_METRICS,
  type ProviderHealthMetrics,
} from "@cognia/provider-types/health-metrics"
import { estimateCJKTokenCount } from "@cognia/rag/cjk-tokenizer"
import { buildRoutingRuntimeAdapters } from "@/lib/ai/routing/runtime-deps"
import { routingPolicy } from "@/lib/ai/routing/routing-policy"
import { useSettingsStore } from "@/stores/settings"
import type { GatewayRoutingSnapshot, GatewaySnapshotProblem } from "@/types/gateway"
import { resolveGatewayDecision, type GatewayDecideRequest } from "./decide"
import { buildGatewaySnapshot } from "./snapshot-publisher"

// Only a provider plugin can declare a subscription.
jest.mock("@/lib/subscription/core/provider-registry", () => ({
  ...jest.requireActual("@/lib/subscription/core/provider-registry"),
  getSubscriptionProvider: (id: string) =>
    fixtures.subscriptions.includes(id) ? { id, billingMode: "subscription" } : undefined,
}))

interface Case {
  name: string
  /** What a client sends. Rust reads `request` from it. */
  body: { model: string }
  request: Omit<GatewayDecideRequest, "requestId" | "model">
  expected: string[]
}

interface Setup {
  name: string
  /** Names from the file's `providers`. */
  providers: string[]
  settings: Partial<AppSettings>
  /** Provider to the models the user keeps out of Auto. */
  autoExcluded?: Record<string, string[]>
  /** Provider to the only models the user left on. */
  offered?: Record<string, string[]>
  /** What the stores hold: by provider, or `provider::model`. */
  telemetry?: {
    health?: Record<string, Partial<ProviderHealthMetrics>>
    rate?: Record<string, { rpm: number; tpm: number }>
    spend?: Record<string, number>
    /** `provider:model` pairs. */
    open?: string[]
    inFlight?: string[]
  }
  snapshot?: GatewayRoutingSnapshot
  /** What the gateway leaves out of the snapshot. */
  problems: GatewaySnapshotProblem[]
  cases: Case[]
}

interface Prompt {
  text: string
  tokens: number
  difficulty: number
  category: string
  outputTokens: number
}

interface Fixtures {
  now: number
  providers: Record<string, CustomProviderSettings>
  /** The providers of a plan the user signed up for. */
  subscriptions: string[]
  prompts: Prompt[]
  setups: Setup[]
}

const FILE = path.join(process.cwd(), "protocol/gateway-routing-fixtures.json")
const fixtures = JSON.parse(readFileSync(FILE, "utf8")) as Fixtures
const updating = process.env.UPDATE_GATEWAY_FIXTURES === "1"

function settingsOf({ providers, settings, autoExcluded, offered }: Setup): AppSettings {
  return {
    ...settings,
    customProviders: providers.map((id) => ({
      ...fixtures.providers[id],
      ...(autoExcluded?.[id] ? { autoExcludedModels: autoExcluded[id] } : {}),
      ...(offered?.[id] ? { enabledModels: offered[id] } : {}),
    })),
    // On without a row, and its models change with every release.
    providerSettings: { anthropic: { providerId: "anthropic", enabled: false } },
  } as unknown as AppSettings
}

/** Put a setup's settings and measurements where the app keeps them. */
function install({ telemetry = {} }: Setup, settings: AppSettings) {
  const { health = {}, rate = {}, spend = {}, open = [], inFlight = [] } = telemetry
  const metrics = (key: string) =>
    health[key] && { ...EMPTY_PROVIDER_HEALTH_METRICS, providerId: key, ...health[key] }
  const running = (matches: (pair: string) => boolean) => inFlight.filter(matches).length
  const keyOf = (pair: string) => pair.replace(":", "::")
  useSettingsStore.setState({ settings })
  setProviderRoutingRuntimeAdapters({
    ...buildRoutingRuntimeAdapters(),
    getHealthMetrics: metrics,
    getDeploymentHealth: metrics,
    getDeploymentCircuitBreakerState: (key) =>
      open.some((pair) => keyOf(pair) === key) ? "open" : "closed",
    getRate: (id) => rate[id] ?? { rpm: 0, tpm: 0 },
    getTodaySpend: (id) => spend[id] ?? 0,
    getInFlight: (id) => running((pair) => pair.startsWith(`${id}:`)),
    getDeploymentInFlight: (key) => running((pair) => keyOf(pair) === key),
  })
}

/**
 * As it goes over the wire, with a day that ends at the same time everywhere and
 * without the model facts, which no route is planned from.
 */
function published(settings: AppSettings): GatewayRoutingSnapshot {
  const snapshot = JSON.parse(JSON.stringify(buildGatewaySnapshot(settings, fixtures.now)))
  for (const provider of snapshot.providers) delete provider.modelMetadata
  for (const limits of snapshot.routingPolicy.providerConstraints) {
    limits.dailyCostResetsAtMs = fixtures.now + 3_600_000
  }
  return snapshot
}

async function planned({ body: { model }, request }: Case, settings: AppSettings) {
  const engine = buildRoutingEngine(settings)
  const [providerId, modelId] = model.split(":")
  const pairs = modelId
    ? (
        await engine.planRoute({
          surface: "gateway",
          selection: { kind: "manual", providerId, modelId },
          ...routingPolicy(settings),
        })
      ).orderedCandidates
    : await resolveGatewayDecision({ requestId: "r", model, ...request }, engine, settings)
  return pairs.map((pair) => `${pair.providerId}:${pair.modelId}`)
}

function measured(text: string): Prompt {
  const task = classifyRoutingTask({ text })
  return {
    text,
    tokens: estimateCJKTokenCount(text),
    difficulty: scoreDifficulty(text),
    category: task.category,
    outputTokens: task.estimatedOutputTokens,
  }
}

beforeAll(() => {
  jest.spyOn(Date, "now").mockReturnValue(fixtures.now)
  if (!updating) return
  fixtures.prompts = fixtures.prompts.map(({ text }) => measured(text))
  for (const setup of fixtures.setups) {
    const settings = settingsOf(setup)
    install(setup, settings)
    const { problems, cases, ...rest } = setup
    Object.assign(setup, { ...rest, snapshot: published(settings), problems, cases })
  }
  writeFileSync(FILE, `${JSON.stringify(fixtures, null, 2)}\n`)
})

afterEach(() => resetProviderRoutingRuntimeAdaptersForTesting())

it("keeps every prompt's size, difficulty and category", () => {
  for (const prompt of fixtures.prompts) expect(measured(prompt.text)).toEqual(prompt)
})

describe.each(fixtures.setups.map((setup) => [setup.name, setup] as const))(
  "%s",
  (_name, setup) => {
    const settings = settingsOf(setup)
    beforeEach(() => install(setup, settings))

    it("publishes the stored snapshot", () => {
      expect(published(settings)).toEqual(setup.snapshot)
    })

    it.each(setup.cases.map((entry) => [entry.name, entry] as const))(
      "%s",
      async (_caseName, entry) => {
        expect(await planned(entry, settings)).toEqual(entry.expected)
      }
    )
  }
)
