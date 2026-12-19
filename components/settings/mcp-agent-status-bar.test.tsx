/**
 * @jest-environment jsdom
 */

import { fireEvent, render, screen } from "@testing-library/react"

import { McpAgentStatusBar } from "./mcp-agent-status-bar"
import type { SurfaceReach } from "@/lib/platform/surface-reach"

jest.mock("next-intl", () => ({
  useTranslations: (ns: string) => (key: string) => `${ns}.${key}`,
}))

let reachMock: SurfaceReach = { available: true }
jest.mock("@/hooks/platform/use-surface-reach", () => ({
  useSurfaceReach: () => reachMock,
}))

const statusesMock = {
  statuses: [
    {
      agent: { id: "claude-code", writable: true, displayName: "Claude Code" },
      path: "/home/.claude.json",
      exists: true,
      inFileCount: 2,
    },
    {
      agent: { id: "vscode", writable: true, displayName: "VS Code" },
      path: "/home/.vscode/mcp.json",
      exists: true,
      parseError: "Unexpected token",
      inFileCount: 0,
    },
    {
      agent: { id: "windsurf", writable: true, displayName: "Windsurf" },
      path: null,
      exists: false,
      inFileCount: 0,
    },
    {
      agent: { id: "cline", writable: false, displayName: "Cline" },
      path: "/home/.cline/mcp.json",
      exists: true,
      inFileCount: 1,
    },
    {
      agent: { id: "roo-code", writable: false, displayName: "Roo Code" },
      path: null,
      exists: false,
      inFileCount: 0,
    },
  ],
  projectedCount: { "claude-code": 2 },
  refresh: jest.fn(),
  loading: false,
  drift: {} as Record<string, { missing: string[]; unmanaged: string[] }>,
}
jest.mock("@/hooks/agent/use-agent-status", () => ({
  hasProjectionDrift: (info?: { missing: string[] }) => (info?.missing.length ?? 0) > 0,
  useAgentStatuses: () => statusesMock,
}))

jest.mock("@/lib/mcp/agent-config-sync", () => ({
  syncToAgent: jest.fn(async () => ({ ok: true, count: 0 })),
}))

beforeEach(() => {
  reachMock = { available: true }
  statusesMock.drift = {}
  statusesMock.statuses[0]!.inFileCount = 2
})

function countLabel(agent: string): HTMLElement {
  const row = screen.getByText(agent).parentElement!
  return Array.from(row.querySelectorAll("span")).find(
    (span) => span.textContent === "mcp.agents.projectedInFile"
  )!
}

describe("<McpAgentStatusBar />", () => {
  it("renders detected agents (including detected read-only) upfront and collapses undetected adapters", () => {
    render(<McpAgentStatusBar />)
    expect(screen.queryByTestId("mcp-agents-unavailable")).not.toBeInTheDocument()
    expect(screen.getByTestId("mcp-agent-status-bar")).toBeInTheDocument()
    expect(screen.getByText("Claude Code")).toBeInTheDocument()
    expect(screen.getByText("VS Code")).toBeInTheDocument()
    expect(screen.getByText("Cline")).toBeInTheDocument()
    expect(screen.getByText("mcp.agents.parseError")).toBeInTheDocument()

    // Undetected adapters start collapsed.
    expect(screen.queryByText("Windsurf")).not.toBeInTheDocument()
    expect(screen.queryByText("Roo Code")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("mcp-agents-toggle-other"))
    expect(screen.getByText("Windsurf")).toBeInTheDocument()
    expect(screen.getByText("Roo Code")).toBeInTheDocument()
  })

  it("flags only a missing projection, never the user's own entries in the file", () => {
    // Two projected, five in the file: three are the user's own servers.
    statusesMock.statuses[0]!.inFileCount = 5
    statusesMock.drift = { "claude-code": { missing: [], unmanaged: ["a", "b", "c"] } }
    const { unmount } = render(<McpAgentStatusBar />)
    expect(countLabel("Claude Code")).toHaveClass("text-muted-foreground")
    unmount()
    statusesMock.drift = { "claude-code": { missing: ["server-a"], unmanaged: [] } }
    render(<McpAgentStatusBar />)
    expect(countLabel("Claude Code")).toHaveClass("text-amber-600")
  })

  it("explains itself instead of vanishing when it cannot run", () => {
    reachMock = { available: false, block: "needs-desktop-shell", remedy: null }
    render(<McpAgentStatusBar />)
    const notice = screen.getByTestId("mcp-agents-unavailable")
    expect(notice).toHaveAttribute("data-cause", "needs-desktop-shell")
    expect(screen.queryByTestId("mcp-agent-status-bar")).not.toBeInTheDocument()
  })

  it("names the cause a standalone browser gets, which is a different one", () => {
    reachMock = { available: false, block: "no-host", remedy: "/pair" }
    render(<McpAgentStatusBar />)
    expect(screen.getByTestId("mcp-agents-unavailable")).toHaveAttribute("data-cause", "no-host")
  })
})
