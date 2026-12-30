/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import en from "@/i18n/messages/en.json"
import { toast } from "@/components/ui/sonner"
import type { MigrationResult, MigrationVendor } from "@/lib/agent-migration/types"
import type { ConfigActivation } from "@/lib/ai/agent/external/lifecycle/service"
import type { CreateExternalAgentInput } from "@cognia/plugin-contract/types/agent/external-agent"

const createConfig = jest.fn<
  Promise<{ id: string; activation: ConfigActivation }>,
  [CreateExternalAgentInput]
>()
let agents: Record<string, { metadata?: Record<string, unknown> }> = {}

jest.mock("@/stores/agent/external-agent-store", () => ({
  useExternalAgentStore: (selector: (state: unknown) => unknown) => selector({ agents }),
}))
jest.mock("@/lib/ai/agent/external/lifecycle/service", () => ({
  getExternalAgentLifecycleService: async () => ({ createConfig }),
}))
jest.mock("@/components/ui/sonner", () => ({
  toast: { success: jest.fn(), warning: jest.fn(), error: jest.fn() },
}))

import { ConnectRuntimeCard } from "./connect-runtime-card"

const result = (artifacts: MigrationResult["artifacts"]): MigrationResult => ({
  vendor: "codex",
  aborted: false,
  artifacts,
})

const renderCard = (vendor: MigrationVendor, migration: MigrationResult) =>
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ConnectRuntimeCard vendor={vendor} result={migration} />
    </NextIntlClientProvider>
  )

beforeEach(() => {
  createConfig.mockReset().mockResolvedValue({ id: "agent-1", activation: { state: "active" } })
  agents = {}
})

describe("ConnectRuntimeCard", () => {
  it("offers the preset that runs the migrated vendor", () => {
    renderCard("codex", result({ settings: { imported: 2, warnings: [] } }))
    expect(screen.getByTestId("connect-runtime-card")).toBeInTheDocument()
    expect(screen.getByText(/Connect Codex/)).toBeInTheDocument()
  })

  it("creates the connection from the preset", async () => {
    renderCard("codex", result({ settings: { imported: 2, warnings: [] } }))
    await userEvent.click(screen.getByTestId("connect-runtime-action"))
    expect(createConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ preset: "codex-app-server" }),
      })
    )
  })

  it("resolves Pi to a real preset, which the map this replaced could not", async () => {
    renderCard("pi", result({ sessions: { imported: 4, warnings: [] } }))
    await userEvent.click(screen.getByTestId("connect-runtime-action"))
    expect(createConfig).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ preset: "pi-rpc" }) })
    )
  })

  it("says already connected instead of creating a duplicate", async () => {
    agents = { "agent-1": { metadata: { preset: "codex-app-server" } } }
    renderCard("codex", result({ settings: { imported: 2, warnings: [] } }))
    expect(screen.getByTestId("connect-runtime-connected")).toBeInTheDocument()
    expect(screen.queryByTestId("connect-runtime-action")).toBeNull()
  })

  it("reports a refused creation instead of looking like it worked", async () => {
    createConfig.mockRejectedValue(new Error("nothing was saved"))
    renderCard("codex", result({ settings: { imported: 1, warnings: [] } }))
    await userEvent.click(screen.getByTestId("connect-runtime-action"))
    expect(screen.getByRole("alert")).toHaveTextContent("The connection could not be created.")
  })

  it("stays hidden when the migration imported nothing", () => {
    // Every category shared, empty or unsupported. Offering to connect off the
    // back of that reads as a result the user did not get.
    renderCard(
      "codex",
      result({
        settings: { imported: 0, skipped: 3, warnings: [] },
        commands: { imported: 0, skipped: 5, warnings: [] },
      })
    )
    expect(screen.queryByTestId("connect-runtime-card")).toBeNull()
  })

  it("switches to connected after a successful create, without a store round trip", async () => {
    renderCard("codex", result({ settings: { imported: 1, warnings: [] } }))
    await userEvent.click(screen.getByTestId("connect-runtime-action"))
    expect(screen.getByTestId("connect-runtime-connected")).toBeInTheDocument()
  })

  it("says why when the agent was created but does not come up", async () => {
    createConfig.mockResolvedValue({
      id: "agent-9",
      activation: { state: "connect-failed", reason: "codex: command not found" },
    })
    renderCard("codex", result({ settings: { imported: 1, warnings: [] } }))
    await userEvent.click(screen.getByTestId("connect-runtime-action"))
    // Created: offering to create it again would add a duplicate.
    expect(screen.queryByTestId("connect-runtime-action")).toBeNull()
    expect(toast.warning).toHaveBeenCalledWith(en.externalAgent.activation.notConnected, {
      description: "codex: command not found",
    })
  })
})
