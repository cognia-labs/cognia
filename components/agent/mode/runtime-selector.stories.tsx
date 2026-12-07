import type { Meta, StoryObj } from "@storybook/nextjs"

import { AgentRuntimeSelector } from "./runtime-selector"
import { resetStore, seedStore } from "@/lib/storybook/seed-stores"
import { useAgentRuntimeStore } from "@/stores/agent"
import { useExternalAgentStore } from "@/stores/agent/external-agent-store"

const meta = {
  title: "Agent/Mode/RuntimeSelector",
  component: AgentRuntimeSelector,
  beforeEach: () => {
    resetStore(useAgentRuntimeStore)
    resetStore(useExternalAgentStore)
  },
} satisfies Meta<typeof AgentRuntimeSelector>

export default meta
type Story = StoryObj<typeof meta>

// The default lane: Claude Code, in the bundled sidecar.
export const ClaudeCode: Story = { args: {} }

// The Cognia loop, the other builtin engine. A thread keeps its engine
// whatever model it picks (ADR-0268 §9).
export const CogniaLoop: Story = {
  decorators: [
    (Story) => {
      seedStore(useAgentRuntimeStore, { runtimeRef: { kind: "builtin", engine: "ai-sdk" } })
      return <Story />
    },
  ],
}

// A stale external selection (the agent it named is gone). The chip repairs
// itself back to the builtin runtime rather than sitting on a lane that cannot
// dispatch.
export const ExternalSelectionRepaired: Story = {
  decorators: [
    (Story) => {
      seedStore(useAgentRuntimeStore, {
        runtimeRef: { kind: "external", agentId: "missing" },
      })
      return <Story />
    },
  ],
}

export const Disabled: Story = {
  args: { disabled: true },
}
