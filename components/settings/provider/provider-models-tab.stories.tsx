import type { Meta, StoryObj } from "@storybook/nextjs"
import { fn } from "storybook/test"

import type { ManagedModel } from "./managed-models"
import { ProviderModelsTab } from "./provider-models-tab"

// Models tab of a provider: which models are on, which ones Auto may use, where
// the list comes from, and the compare column. Pure props.

const model = (id: string, over: Partial<ManagedModel> = {}): ManagedModel => ({
  id,
  name: id,
  origin: "listed",
  usable: true,
  metadata: {},
  ...over,
})

const MODELS: ManagedModel[] = [
  model("gpt-5.4", {
    name: "GPT-5.4",
    metadata: {
      supportsTools: true,
      supportsVision: true,
      supportsReasoning: true,
      contextLength: 1_000_000,
      maxOutputTokens: 128_000,
      pricing: { promptPer1M: 2, completionPer1M: 8 },
    },
    catalog: { id: "gpt-5.4", family: "gpt-5", releaseDate: "2026-01-15", knowledge: "2025-10" },
  }),
  model("o3", {
    metadata: { supportsTools: true, supportsReasoning: true, contextLength: 200_000 },
    catalog: { id: "o3", variants: ["low", "medium", "high"], releaseDate: "2025-12-01" },
  }),
  model("gpt-3.5-turbo", {
    name: "GPT-3.5 Turbo",
    status: "deprecated",
    usable: false,
    metadata: { contextLength: 16_000 },
  }),
  model("ft:company-model"),
  model("gone-model", { origin: "unlisted" }),
  model("gpt-5-nano", { name: "GPT-5 nano", origin: "public" }),
]

const meta = {
  title: "Settings/Provider/ProviderModelsTab",
  component: ProviderModelsTab,
  parameters: { layout: "fullscreen" },
  decorators: [
    (Story) => (
      <div className="@container/provider-pane flex h-[560px] flex-col">
        <Story />
      </div>
    ),
  ],
  args: {
    providerId: "openai",
    providerName: "OpenAI",
    models: MODELS,
    settings: { providerId: "openai", enabled: true, defaultModel: "gpt-5.4" },
    source: { kind: "provider", checkedAt: Date.now() - 5 * 60_000 },
    refresh: { status: "idle" },
    onSettingsChange: fn(),
    onRefresh: fn(),
    onTestConnection: fn(),
  },
} satisfies Meta<typeof ProviderModelsTab>

export default meta
type Story = StoryObj<typeof meta>

// Every model is on, and the provider was asked for its list.
export const All: Story = {}

// A list the user chose. One model stays out of Auto.
export const Chosen: Story = {
  args: {
    settings: {
      providerId: "openai",
      enabled: true,
      defaultModel: "gpt-5.4",
      enabledModels: ["o3", "gone-model"],
      autoExcludedModels: ["o3"],
    },
  },
}

// Nothing is on.
export const None: Story = {
  args: {
    settings: {
      providerId: "openai",
      enabled: true,
      defaultModel: "gpt-5.4",
      allModelsDisabled: true,
    },
  },
}

// Two models ticked for the comparison.
export const Comparing: Story = {
  args: {
    compare: {
      keys: ["openai:gpt-5.4", "openai:o3"],
      onToggle: fn(),
      onOpen: fn(),
      onClear: fn(),
    },
  },
}

// The provider was asked and refused.
export const RefreshFailed: Story = {
  args: {
    source: { kind: "catalog" },
    refresh: { status: "failed", message: "Failed to fetch models: 401 Unauthorized" },
  },
}

// Only the rows in view are mounted.
export const Thousands: Story = {
  args: { models: Array.from({ length: 5000 }, (_, index) => model(`vendor/model-${index}`)) },
}

export const Empty: Story = { args: { models: [], source: { kind: "typed" } } }
