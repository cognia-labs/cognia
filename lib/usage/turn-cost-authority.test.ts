import type { SendOptions } from "@cognia/agent-config-types"

import { turnCostAuthority } from "./turn-cost-authority"

const sent = (runtimeAdapter: string, provider?: string) =>
  ({ provider, execution: { runtimeAdapter } }) as unknown as SendOptions

describe("turnCostAuthority", () => {
  it("believes the Claude Agent SDK only for the provider it calls itself", () => {
    expect(turnCostAuthority(sent("claude-agent-sdk", "anthropic"))).toBe(true)
    expect(turnCostAuthority(sent("claude-agent-sdk"))).toBe(true)
    expect(turnCostAuthority(sent("claude-agent-sdk", "deepseek"))).toBe(false)
  })

  it("leaves the AI SDK's figure to its size", () => {
    expect(turnCostAuthority(sent("ai-sdk", "anthropic"))).toBeUndefined()
    expect(turnCostAuthority(undefined)).toBeUndefined()
  })
})
