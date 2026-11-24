#!/usr/bin/env node
/**
 * The load compose profile's provider stub (ADR-0259 §11): the fixture model
 * (`scripts/smoke/agents/fixture-model.ts`) answering at a scenario's
 * provider profile, with its faults and seed, on Anthropic Messages and
 * OpenAI chat completions.
 *
 *   node scripts/load/provider-stub.ts --scenario host-quick --port 4030
 *
 * The scenario comes from `--scenario` or `$LOAD_SCENARIO` (a name under
 * `protocol/load/scenarios/` or a file), the port from `--port` or `$PORT`.
 * A Host points its provider here: `ANTHROPIC_BASE_URL` on a single-user Host
 * (its built-in chat runs through the Claude Agent SDK), a deployment profile's
 * endpoint on a multi-tenant one. `/healthz` answers 204 once it listens.
 *
 * Every answer is the same text, long enough for the profile's longest
 * answer to split into the drawn number of deltas.
 */
import path from "node:path"
import process from "node:process"
import { parseArgs } from "node:util"

import { startFixtureModel, type FixtureModel } from "../smoke/agents/fixture-model.ts"
import { PROTOCOL_LOAD_DIR, loadScenario, type Scenario } from "./lib/scenario.ts"

/** A reply with enough characters for any profile's output length (one per delta at least). */
export function stubReply(characters = 16_384): string {
  const sentence = "The load stub answers with this sentence again and again. "
  return sentence.repeat(Math.ceil(characters / sentence.length)).slice(0, characters)
}

/** The models the stub lists: the scenario's own, when it names one. */
export function stubModels(scenario: Scenario): string[] {
  return scenario.workload.kind === "host-chat-turn"
    ? [scenario.workload.model.model]
    : ["load-stub"]
}

export interface ProviderStubOptions {
  scenario: string
  host?: string
  port?: number
}

export function scenarioPath(value: string): string {
  return value.endsWith(".json")
    ? path.resolve(value)
    : path.join(PROTOCOL_LOAD_DIR, "scenarios", `${value}.json`)
}

export async function startProviderStub(
  options: ProviderStubOptions
): Promise<{ model: FixtureModel; scenario: Scenario }> {
  const { scenario, profile } = loadScenario(scenarioPath(options.scenario))
  const reply = stubReply()
  const model = await startFixtureModel({
    models: stubModels(scenario),
    latencyProfile: profile,
    faults: scenario.provider.faults,
    seed: scenario.seed,
    reply: () => ({ text: reply }),
    route: (request, response) => {
      if (request.method !== "GET" || (request.url ?? "").split("?")[0] !== "/healthz") return false
      response.writeHead(204).end()
      return true
    },
    host: options.host ?? "0.0.0.0",
    port: options.port ?? 4030,
  })
  return { model, scenario }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      scenario: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
    },
  })
  const scenario = values.scenario ?? process.env.LOAD_SCENARIO
  if (!scenario) throw new Error("--scenario or $LOAD_SCENARIO names the scenario to serve")
  const port = Number(values.port ?? process.env.PORT ?? 4030)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`bad port ${port}`)
  const { model, scenario: loaded } = await startProviderStub({
    scenario,
    port,
    ...(values.host ? { host: values.host } : {}),
  })
  console.log(
    `[provider-stub] ${loaded.name}: profile ${loaded.provider.profile}, seed ${loaded.seed}, listening on port ${port}`
  )
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void model.close().then(() => process.exit(0))
    })
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`[provider-stub] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
