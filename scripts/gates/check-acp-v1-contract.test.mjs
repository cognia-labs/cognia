import assert from "node:assert/strict"
import test from "node:test"

import { ACP_V1_CONTRACT, validateAcpV1Coverage } from "./lib/acp-v1-contract.mjs"

test("pins the stable and preview ACP v1.38 schema plus SDK 2.15 artifacts", () => {
  assert.equal(ACP_V1_CONTRACT.protocolVersion, 1)
  assert.equal(ACP_V1_CONTRACT.schema.stable.version, "1.38.0")
  assert.equal(
    ACP_V1_CONTRACT.schema.stable.sha256,
    "20733502ca057586f264ace225f4ce8145fbf2ad7eeef7634cdd09bc86223fd2"
  )
  assert.equal(
    ACP_V1_CONTRACT.schema.preview.sha256,
    "2a6ae9243dacafe971d4372915bed60b77742f2c5452f562a94798856506d1b7"
  )
  assert.equal(ACP_V1_CONTRACT.sdk.version, "2.15.0")
  assert.equal(
    ACP_V1_CONTRACT.sdk.integrity,
    "sha512-mB6TH8bRutv8sIO6/nfUzPbTGU+8wYgrK/YCl77CZppBw+LJngYIWVqho5W5ZdkUc7gApjw973HrRIAwfu6Cbg=="
  )
})

test("keeps stable, preview-gated, and receive-only compatibility paths separate", () => {
  assert.ok(ACP_V1_CONTRACT.stable.clientToAgent.includes("session/list"))
  assert.ok(ACP_V1_CONTRACT.stable.clientToAgent.includes("auth/status"))
  assert.ok(ACP_V1_CONTRACT.stable.clientToAgent.includes("session/set_title"))
  assert.ok(ACP_V1_CONTRACT.stable.agentToClient.includes("elicitation/create"))
  assert.ok(ACP_V1_CONTRACT.stable.agentToClient.includes("auth/status_update"))
  assert.ok(ACP_V1_CONTRACT.stable.updates.includes("compaction_update"))
  assert.ok(ACP_V1_CONTRACT.stable.updates.includes("plan_update"))
  assert.ok(ACP_V1_CONTRACT.stable.updates.includes("notice"))
  assert.ok(ACP_V1_CONTRACT.stable.updates.includes("subagent_update"))
  assert.ok(ACP_V1_CONTRACT.preview.clientToAgent.includes("providers/list"))
  assert.ok(ACP_V1_CONTRACT.preview.agentToClient.includes("mcp/message"))
  assert.ok(ACP_V1_CONTRACT.compatibility.agentMethods.includes("session/set_model"))
  assert.ok(ACP_V1_CONTRACT.compatibility.clientMethods.includes("mcp/connect"))
  assert.ok(!ACP_V1_CONTRACT.stable.clientToAgent.includes("providers/list"))
  assert.ok(!ACP_V1_CONTRACT.stable.clientToAgent.includes("session/set_model"))
  assert.equal(ACP_V1_CONTRACT.reserved.v2.advertised, false)
})

test("reports every missing stable method and update without accepting aliases", () => {
  const result = validateAcpV1Coverage({
    clientToAgent: ["initialize", "session/set_model"],
    agentToClient: ["session/update"],
    protocol: [],
    updates: ["agent_message_chunk", "thought_message_chunk", "config_options_update"],
  })

  assert.ok(result.missing.clientToAgent.includes("session/list"))
  assert.ok(result.missing.agentToClient.includes("terminal/create"))
  assert.deepEqual(result.missing.protocol, ["$/cancel_request"])
  assert.ok(result.missing.updates.includes("agent_thought_chunk"))
  assert.ok(result.unstableOrLegacy.clientToAgent.includes("session/set_model"))
  assert.ok(result.unstableOrLegacy.updates.includes("thought_message_chunk"))
  assert.equal(result.complete, false)
})

test("accepts exact stable coverage and permits future unknown methods", () => {
  const result = validateAcpV1Coverage({
    clientToAgent: [...ACP_V1_CONTRACT.stable.clientToAgent, "session/future"],
    agentToClient: [...ACP_V1_CONTRACT.stable.agentToClient, "client/future"],
    protocol: [...ACP_V1_CONTRACT.stable.protocol],
    updates: [...ACP_V1_CONTRACT.stable.updates, "future_update"],
  })

  assert.equal(result.complete, true)
  assert.deepEqual(result.missing, {
    clientToAgent: [],
    agentToClient: [],
    protocol: [],
    updates: [],
  })
  assert.deepEqual(result.unknown.clientToAgent, ["session/future"])
  assert.deepEqual(result.unknown.agentToClient, ["client/future"])
  assert.deepEqual(result.unknown.updates, ["future_update"])
})
