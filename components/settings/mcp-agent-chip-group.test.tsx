/** @jest-environment jsdom */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() },
}))

const mockIsTauri = jest.fn(() => true)
jest.mock("@/lib/tauri", () => ({ isTauri: () => mockIsTauri() }))

const updateMcpServer = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/db/mcp-servers", () => ({
  updateMcpServer: (...args: unknown[]) => updateMcpServer(...args),
}))

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import type { McpServer } from "@cognia/agent-config-types"
import type { AgentStatus } from "@/hooks/agent/use-agent-status"

import { McpAgentChipGroup } from "./mcp-agent-chip-group"

const server = {
  id: "mcp-a",
  name: "alpha",
  transport: "stdio",
  config: { command: "alpha" },
  enabled: true,
  appsEnabled: {},
  createdAt: 1,
  updatedAt: 1,
} satisfies McpServer

const detectedStatus = {
  agent: {
    id: "claude-code",
    displayName: "Claude Code",
    writable: true,
    format: "json",
    parse: () => [],
    project: () => ({}),
  },
  path: "/tmp/settings.json",
  exists: true,
  inFileCount: 0,
  inFileNames: new Set<string>(),
} satisfies AgentStatus

const undetectedStatus = {
  agent: {
    id: "cursor",
    displayName: "Cursor",
    writable: true,
    format: "json",
    parse: () => [],
    project: () => ({}),
  },
  path: null,
  exists: false,
  inFileCount: 0,
  inFileNames: new Set<string>(),
} satisfies AgentStatus

beforeEach(() => {
  mockIsTauri.mockReturnValue(true)
  updateMcpServer.mockClear()
  ;(toast.warning as jest.Mock).mockClear()
})

describe("McpAgentChipGroup", () => {
  it("explains desktop-only requirement off Tauri instead of reporting no agents detected", () => {
    mockIsTauri.mockReturnValue(false)
    render(<McpAgentChipGroup server={server} statuses={[undetectedStatus]} />)
    expect(screen.getByText("desktopOnly")).toBeInTheDocument()
    expect(screen.queryByText("noneDetected")).not.toBeInTheDocument()
  })

  it("surfaces detected agents with parse errors and disables their toggle", () => {
    const broken: AgentStatus = { ...detectedStatus, parseError: "Bad JSON" }
    render(<McpAgentChipGroup server={server} statuses={[broken]} />)
    expect(screen.getByText("parseErrorShort")).toBeInTheDocument()
    expect(screen.getByRole("switch", { name: "Claude Code" })).toBeDisabled()
  })
  it("renders only detected agents from the supplied catalog snapshot", () => {
    render(<McpAgentChipGroup server={server} statuses={[detectedStatus, undetectedStatus]} />)
    expect(screen.getByRole("switch", { name: "Claude Code" })).toBeInTheDocument()
    expect(screen.queryByRole("switch", { name: "Cursor" })).not.toBeInTheDocument()
  })

  it("shows a calm empty notice when no external agents are detected", () => {
    render(<McpAgentChipGroup server={server} statuses={[undetectedStatus]} />)
    expect(screen.getByText("noneDetected")).toBeInTheDocument()
  })

  it("flags an agent row when this server is missing from its config file", () => {
    render(
      <McpAgentChipGroup
        server={{ ...server, appsEnabled: { "claude-code": true } }}
        statuses={[detectedStatus]}
        drift={{ "claude-code": { missing: ["alpha"], unmanaged: [] } }}
      />
    )
    expect(screen.getByText("drifted")).toBeInTheDocument()
  })

  it("updates the selected Agent projection without loading its own snapshot", async () => {
    render(<McpAgentChipGroup server={server} statuses={[detectedStatus]} />)
    fireEvent.click(screen.getByRole("switch", { name: "Claude Code" }))
    await waitFor(() =>
      expect(updateMcpServer).toHaveBeenCalledWith("mcp-a", {
        appsEnabled: { "claude-code": true },
      })
    )
  })

  it("warns when projection must resolve a credential into the Agent's plaintext file", async () => {
    render(
      <McpAgentChipGroup
        server={{
          ...server,
          config: {
            command: "alpha",
            env: { API_TOKEN: { secretRef: "mcp/mcp-a/env/API_TOKEN" } },
          },
        }}
        statuses={[detectedStatus]}
      />
    )
    fireEvent.click(screen.getByRole("switch", { name: "Claude Code" }))

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith("plaintextCredentialWarning"))
  })
})
