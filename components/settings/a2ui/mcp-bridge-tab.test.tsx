/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}))

const mockUpdateMcpServer = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/db/mcp-servers", () => ({
  updateMcpServer: (...args: unknown[]) => mockUpdateMcpServer(...args),
}))

const mockGet = jest.fn()
const mockFirst = jest.fn()
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({
    mcpServers: {
      where: () => ({ equals: () => ({ first: mockFirst }) }),
      get: mockGet,
    },
  }),
}))

const mockUseBridgeHealth = jest.fn()
jest.mock("@/hooks/a2ui", () => ({
  useBridgeHealth: () => mockUseBridgeHealth(),
}))

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import type { McpServer } from "@cognia/agent-config-types"
import { McpBridgeTab } from "./mcp-bridge-tab"

const bridgeRow: McpServer = {
  id: "mcp-a2ui",
  name: "a2ui-bridge",
  transport: "stdio",
  config: { command: "node", args: ["a2ui-mcp.mjs"] },
  enabled: true,
  appsEnabled: { "claude-code": false },
  createdAt: 1,
  updatedAt: 1,
} as McpServer

beforeEach(() => {
  jest.clearAllMocks()
  mockFirst.mockResolvedValue(bridgeRow)
  mockGet.mockResolvedValue({ ...bridgeRow, appsEnabled: { "claude-code": true } })
  mockUseBridgeHealth.mockReturnValue({
    isTauri: true,
    liveSurfaceCount: 0,
    sidecarDir: "/app/sidecar",
    socketPath: "/tmp/a2ui.sock",
  })
})

describe("McpBridgeTab", () => {
  it("routes agent projection switches through updateMcpServer instead of bypassing sync", async () => {
    render(<McpBridgeTab />)
    const toggle = await screen.findByRole("switch", { name: "claude-code" })
    fireEvent.click(toggle)
    await waitFor(() =>
      expect(mockUpdateMcpServer).toHaveBeenCalledWith(
        "mcp-a2ui",
        expect.objectContaining({
          appsEnabled: expect.objectContaining({ "claude-code": true }),
        })
      )
    )
  })

  it("reports web mode honestly instead of faking a passing connection test", async () => {
    mockUseBridgeHealth.mockReturnValue({
      isTauri: false,
      liveSurfaceCount: 0,
      sidecarDir: null,
      socketPath: null,
    })
    render(<McpBridgeTab />)
    const button = await screen.findByRole("button", { name: "status.testConnection" })
    fireEvent.click(button)
    expect(toast.info).toHaveBeenCalledWith("status.webModeNotice")
    expect(toast.success).not.toHaveBeenCalled()
  })
})
