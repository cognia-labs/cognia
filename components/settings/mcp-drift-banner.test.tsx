/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"
import { McpDriftBanner } from "./mcp-drift-banner"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
jest.mock("@/lib/mcp/agent-config-sync", () => ({ syncToAgent: jest.fn() }))
jest.mock("@/hooks/agent/use-agent-status", () => ({
  useAgentStatuses: () => ({
    statuses: [
      {
        agent: { id: "claude-code", displayName: "Claude Code", writable: true },
        exists: true,
        parseError: null,
      },
    ],
    drift: { "claude-code": { missing: ["server-a"], unmanaged: ["server-ext"] } },
    refresh: jest.fn(),
  }),
}))

it("expands drift details and routes unmanaged import back to the caller", () => {
  const onImportAgent = jest.fn()
  render(<McpDriftBanner onImportAgent={onImportAgent} />)

  const trigger = screen.getByRole("button", { name: "Claude Code" })
  expect(trigger).toHaveAttribute("data-slot", "button")
  fireEvent.click(trigger)
  expect(screen.getByText("server-a")).toBeInTheDocument()
  expect(screen.getByText("server-ext")).toBeInTheDocument()

  fireEvent.click(screen.getByRole("button", { name: "importUnmanaged" }))
  expect(onImportAgent).toHaveBeenCalledWith("claude-code")
})
