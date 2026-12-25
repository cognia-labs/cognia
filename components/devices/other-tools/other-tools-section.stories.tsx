import type { Meta, StoryObj } from "@storybook/nextjs"

import type { changeDiscovery } from "@/lib/plugin/discovery/client"
import type { DiscoveryRecords, DiscoverySource } from "@/lib/plugin/discovery/protocol"
import type { PreparedEndpoint } from "@/lib/plugin/endpoints/adding"

import {
  answered,
  demoOverview,
  demoRow,
  httpRecords,
  httpSource,
  mcpSource,
  programRecords,
  programSource,
} from "./fixtures"
import { OtherToolsSection } from "./other-tools-section"

const load =
  (answers: Record<string, DiscoveryRecords>) =>
  async (_host: unknown, { endpointId }: { endpointId: string }) =>
    answers[endpointId] ?? answered([])

const prepared: PreparedEndpoint = {
  pluginId: "demo.t3",
  pluginName: "T3 Code",
  declarationId: "t3",
  label: "T3 Code",
  access: {
    kind: "mcp",
    tools: [
      { name: "t3_environment_read", risk: "read" },
      { name: "t3_project_list", risk: "read" },
      { name: "t3_thread_archive", risk: "write" },
    ],
    scopes: ["orchestration:read"],
  },
  choices: [
    { token: "a", target: "http://127.0.0.1:3773/mcp", process: "t3", isThisHost: true },
    { token: "b", target: "https://t3.example.com/mcp", isThisHost: false },
  ],
}

const all = load({ "orca-1": answered(programRecords), "models-1": answered(httpRecords) })

const meta = {
  title: "Devices/OtherToolsSection",
  component: OtherToolsSection,
  parameters: { layout: "padded" },
  args: {
    row: demoRow(),
    host: "demo",
    overview: demoOverview,
    reload: () => undefined,
    load: all,
    change: (async () => prepared) as unknown as typeof changeDiscovery,
  },
  decorators: [
    (Story) => (
      <div className="@container/device-pane mx-auto max-w-3xl">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof OtherToolsSection>

export default meta
type Story = StoryObj<typeof meta>

export const Found: Story = {}

export const FirstUse: Story = { args: { overview: { ...demoOverview, sources: [] } } }

const down = (code: string, change: object = {}): DiscoveryRecords =>
  ({ records: [], complete: false, failure: { code, ...change } }) as DiscoveryRecords

const twin = (endpointId: string, change: Partial<DiscoverySource>): DiscoverySource => ({
  ...programSource,
  endpointId,
  ...change,
})

export const EverythingFails: Story = {
  args: {
    overview: {
      ...demoOverview,
      sources: [
        programSource,
        twin("old", { label: "Orca on the shared volume" }),
        twin("gone", { label: "Orca nightly", state: "missing" }),
        httpSource,
        twin("asks", { label: "Orca beta", state: "needs-confirmation" }),
        mcpSource,
      ],
    },
    load: load({
      "orca-1": down("not-running"),
      old: down("unsupported-version", { minimumVersion: "1.4.0" }),
      "models-1": down("access-denied"),
    }),
  },
}

export const AnotherHost: Story = {
  args: {
    row: demoRow({
      ref: "host:h1",
      kind: "remote-host",
      hostId: "h1",
      label: "studio-linux",
      runtime: { ...demoRow().runtime, isRoutingTarget: false },
    }),
  },
}

const long = "a-very-long-worktree-name-that-someone-made-for-one-experiment-with-payments"
export const Extreme: Story = {
  args: {
    load: load({
      "orca-1": answered(
        Array.from({ length: 30 }, (_, index) => ({
          id: `w${index}`,
          name: index === 0 ? long : `worktree-${index}`,
          kind: "worktree",
          path: index === 0 ? `/work/${long}/${long}` : `/work/worktree-${index}`,
          place: index % 5 === 4 ? "unknown" : "this-host",
          ...(index % 3 === 0 ? {} : { branch: `feature/branch-${index}` }),
        })),
        { complete: false }
      ),
      "models-1": answered([
        {
          id: "m",
          name: "Ollama",
          kind: "service",
          models: Array.from({ length: 40 }, (_, index) => `library/model-${index}:latest`),
        },
        { id: "none", name: "llama.cpp", kind: "service", models: [] },
      ]),
    }),
  },
}
