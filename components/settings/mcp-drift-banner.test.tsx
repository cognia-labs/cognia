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

it("surfaces unmanaged-only drift with Import unmanaged and omits Re-sync when nothing is missing", () => {
  mockDrift = { "claude-code": { missing: [], unmanaged: ["hand-edited"] } }
  const onImportAgent = jest.fn()
  render(<McpDriftBanner onImportAgent={onImportAgent} />)

  expect(screen.getByRole("button", { name: "importUnmanaged" })).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "resync" })).not.toBeInTheDocument()
})
