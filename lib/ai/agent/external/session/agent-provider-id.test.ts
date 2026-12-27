import {
  EXTERNAL_AGENT_PROVIDER_ID,
  externalAgentIdFromProviderId,
  externalAgentProviderId,
  isExternalAgentProviderId,
} from "./agent-provider-id"

it("marks an agent's own model and reads the agent back", () => {
  const marker = externalAgentProviderId("team/codex 1")
  expect(isExternalAgentProviderId(marker)).toBe(true)
  expect(externalAgentIdFromProviderId(marker)).toBe("team/codex 1")
})

it("takes no real provider, and no agent from the bare marker", () => {
  expect(isExternalAgentProviderId("openai")).toBe(false)
  expect(isExternalAgentProviderId(undefined)).toBe(false)
  expect(isExternalAgentProviderId(EXTERNAL_AGENT_PROVIDER_ID)).toBe(true)
  expect(externalAgentIdFromProviderId(EXTERNAL_AGENT_PROVIDER_ID)).toBeNull()
  expect(externalAgentIdFromProviderId(`${EXTERNAL_AGENT_PROVIDER_ID}:%`)).toBeNull()
})
