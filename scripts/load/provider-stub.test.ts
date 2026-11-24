import assert from "node:assert/strict"
import test from "node:test"

import { planRequest, planTokens } from "./lib/profile.ts"
import { loadScenario } from "./lib/scenario.ts"
import { scenarioPath, startProviderStub, stubReply } from "./provider-stub.ts"

test("the stub serves a scenario's profile on Anthropic Messages, with its seed", async () => {
  const { model, scenario } = await startProviderStub({
    scenario: "host-quick",
    host: "127.0.0.1",
    port: 0,
  })
  try {
    assert.equal(scenario.name, "host-quick")
    assert.equal((await fetch(model.baseUrl.replace("/v1", "/healthz"))).status, 204)
    const models = await (
      await fetch(`${model.baseUrl}/models`, { headers: { "anthropic-version": "2023-06-01" } })
    ).json()
    assert.deepEqual(
      models.data.map((entry: { id: string }) => entry.id),
      ["load-stub"]
    )
    const response = await fetch(`${model.baseUrl}/messages`, {
      method: "POST",
      headers: { "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "load-stub", max_tokens: 64, messages: [], stream: true }),
    })
    const text = await response.text()
    const deltas = text.split("\n").filter((line) => line.includes('"text_delta"')).length
    // The first request's plan, drawn from the scenario's own profile and seed.
    const { profile } = loadScenario(scenarioPath("host-quick"))
    const plan = planRequest(profile, scenario.provider.faults, scenario.seed, 0)
    assert.equal(deltas, planTokens(plan))
    assert.match(text, /event: message_stop/)
  } finally {
    await model.close()
  }
})

test("the reply is long enough to split into any profile's deltas", () => {
  assert.equal(stubReply().length, 16_384)
  assert.equal(stubReply(10), "The load s")
  assert.match(scenarioPath("host-step"), /protocol\/load\/scenarios\/host-step\.json$/)
  assert.equal(scenarioPath("/tmp/x.json"), "/tmp/x.json")
})
