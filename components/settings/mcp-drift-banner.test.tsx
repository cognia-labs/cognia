/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"
import { McpDriftBanner } from "./mcp-drift-banner"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
jest.mock("@/lib/mcp/agent-config-sync", () => ({ syncToAgent: jest.fn() }))

let mockDrift: Record<string, { missing: string[]; unmanaged: string[] }> = {
  "claude-code": { missing: ["server-a"], unmanaged: ["server-ext"] },
}
jest.mock("@/hooks/agent/use-agent-status", () => ({
  hasProjectionDrift: (info?: { missing: string[] }) => (info?.missing.length ?? 0) > 0,
  useAgentStatuses: () => ({
    statuses: [
      {
        agent: { id: "claude-code", displayName: "Claude Code", writable: true },
        exists: true,
        parseError: null,
      },
    ],
    drift: mockDrift,
    refresh: jest.fn(),
  }),
}))

beforeEach(() => {
  mockDrift = { "claude-code": { missing: ["server-a"], unmanaged: ["server-ext"] } }
})

it("expands drift details and routes unmanaged import back to the caller", () => {
  const onImportAgent = jest.fn()
  render(<McpDriftBanner onImportAgent={onImportAgent} />)

  const trigger = screen.getByRole("button", { name: "Claude Code" })
  expect(trigger).toHaveAttribute("data-slot", "button")
  fireEvent.click(trigger)
  expect(screen.getByText("server-a")).toBeInTheDocument()
  expect(screen.getByText("server-ext")).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "resync" })).toBeInTheDocument()

  fireEvent.click(screen.getByRole("button", { name: "importUnmanaged" }))
  expect(onImportAgent).toHaveBeenCalledWith("claude-code")
})

it("raises no warning for the user's own unmanaged entries alone", () => {
  // A hand-configured server in the agent's file is not drift: nothing Cognia
  // projects is missing, and a re-sync would have nothing to repair.
  mockDrift = { "claude-code": { missing: [], unmanaged: ["hand-edited"] } }
  const { container } = render(<McpDriftBanner onImportAgent={jest.fn()} />)

  expect(container).toBeEmptyDOMElement()
})
