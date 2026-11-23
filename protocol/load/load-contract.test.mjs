// Every committed load scenario and provider profile satisfies the contract
// (ADR-0259 §9), and every profile file is used by a scenario or says why not.
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

import { loadScenario, parseProviderProfile } from "../../scripts/load/lib/scenario.ts"
import { planArrivals, stageExpectedArrivals } from "../../scripts/load/lib/arrival.ts"

const dir = path.dirname(fileURLToPath(import.meta.url))
const scenarioFiles = readdirSync(path.join(dir, "scenarios"))
  .filter((name) => name.endsWith(".json"))
  .map((name) => path.join(dir, "scenarios", name))
const profileFiles = readdirSync(path.join(dir, "provider-profiles"))
  .filter((name) => name.endsWith(".json"))
  .map((name) => path.join(dir, "provider-profiles", name))

test("there are scenarios and profiles to check", () => {
  assert.ok(scenarioFiles.length > 0)
  assert.ok(profileFiles.length > 0)
})

for (const file of scenarioFiles) {
  test(`${path.basename(file)} is a valid scenario named after its file`, () => {
    const { scenario } = loadScenario(file)
    assert.equal(`${scenario.name}.json`, path.basename(file))
  })

  test(`${path.basename(file)} sizes its generator for its peak rate`, () => {
    const { scenario } = loadScenario(file)
    // A slot is held at most requestTimeoutMs, so fewer slots than
    // peak rate × timeout can drop arrivals while the system is still answering.
    const peakRate = Math.max(
      ...scenario.stages.map((stage) => Math.max(stage.ratePerSecond, stage.rampFromPerSecond ?? 0))
    )
    assert.ok(
      scenario.maxInFlight >= (peakRate * scenario.requestTimeoutMs) / 1000,
      `maxInFlight ${scenario.maxInFlight} < ${peakRate}/s × ${scenario.requestTimeoutMs} ms`
    )
  })

  test(`${path.basename(file)} plans about as many arrivals as its stages integrate to`, () => {
    const { scenario } = loadScenario(file)
    const expected = scenario.stages.reduce((sum, stage) => sum + stageExpectedArrivals(stage), 0)
    let planned = 0
    for (const _ of planArrivals(scenario)) planned += 1
    const tolerance =
      scenario.arrival.process === "poisson" ? 5 * Math.sqrt(expected) : scenario.stages.length
    assert.ok(Math.abs(planned - expected) <= tolerance, `${planned} planned, ${expected} expected`)
  })
}

for (const file of profileFiles) {
  test(`${path.basename(file)} is a valid profile named after its file`, () => {
    const profile = parseProviderProfile(JSON.parse(readFileSync(file, "utf8")), file)
    assert.equal(`${profile.name}.json`, path.basename(file))
  })
}

test("every profile is used by a scenario", () => {
  const used = new Set(scenarioFiles.map((file) => loadScenario(file).scenario.provider.profile))
  for (const file of profileFiles) {
    assert.ok(
      used.has(path.basename(file, ".json")),
      `${path.basename(file)} is used by no scenario`
    )
  }
})
