import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { GatewayClientConnections } from "./gateway-client-connections"
import type { GatewayClientConnectionReport } from "@/types/gateway"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${Object.values(values).join(",")}` : key,
}))
jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => true) }))
jest.mock("@/lib/tauri/gateway", () => ({
  gatewayClientStatus: jest.fn(),
  gatewayClientConnect: jest.fn(),
  gatewayClientRollback: jest.fn(),
}))
const api = jest.requireMock("@/lib/tauri/gateway")
const report: GatewayClientConnectionReport = {
  ownerAccountId: "owner",
  accountGeneration: 3,
  clients: [
    {
      client: "claude-code",
      installed: true,
      path: "/test/.claude/settings.json",
      sourcePaths: ["/test/.claude/settings.json"],
      revision: "read-version",
      state: "unmanaged",
      modelAlias: null,
      helperAlias: null,
      endpoint: null,
      backupPaths: [],
      connectionVerified: false,
      supportsHelper: true,
      errorCode: null,
    },
    {
      client: "gemini",
      installed: false,
      path: "/test/.gemini/settings.json",
      sourcePaths: ["/test/.gemini/settings.json", "/test/.gemini/.env"],
      revision: "missing",
      state: "unmanaged",
      modelAlias: null,
      helperAlias: null,
      endpoint: null,
      backupPaths: [],
      connectionVerified: false,
      supportsHelper: false,
      errorCode: null,
    },
  ],
}

beforeEach(() => {
  jest.clearAllMocks()
  api.gatewayClientStatus.mockResolvedValue(report)
  api.gatewayClientConnect.mockResolvedValue({
    ...report,
    clients: [
      {
        ...report.clients[0],
        state: "configured",
        modelAlias: "fast",
        endpoint: "http://127.0.0.1:8317",
        connectionVerified: true,
        backupPaths: ["/test/private-backup"],
      },
    ],
  })
  api.gatewayClientRollback.mockResolvedValue(report)
})

it("applies the selected aliases against the reviewed owner and file revision", async () => {
  const user = userEvent.setup()
  render(
    <GatewayClientConnections
      primaryAlias="fast"
      helperAlias="helper"
      running
      accountGeneration={3}
    />
  )
  await user.click(await screen.findByRole("button", { name: "clientApply:clientClaudeCode" }))
  expect(api.gatewayClientConnect).toHaveBeenCalledWith({
    client: "claude-code",
    modelAlias: "fast",
    helperAlias: "helper",
    expectedRevision: "read-version",
    ownerAccountId: "owner",
    accountGeneration: 3,
  })
  expect(await screen.findByText("clientVerified")).toBeInTheDocument()
  expect(screen.getByText("http://127.0.0.1:8317")).toBeInTheDocument()
})

it("does not enable configuration for an absent executable", async () => {
  render(<GatewayClientConnections primaryAlias="fast" running accountGeneration={3} />)
  expect(await screen.findByRole("button", { name: "clientApply:clientGemini" })).toBeDisabled()
  expect(screen.getByText("clientNotInstalled")).toBeInTheDocument()
})

it("shows a conflict without claiming a connection succeeded", async () => {
  api.gatewayClientConnect.mockRejectedValue(new Error("gateway_client_config_changed"))
  const user = userEvent.setup()
  render(<GatewayClientConnections primaryAlias="fast" running accountGeneration={3} />)
  await user.click(await screen.findByRole("button", { name: "clientApply:clientClaudeCode" }))
  expect(await screen.findByText("clientConfigChanged")).toBeInTheDocument()
  expect(screen.queryByText("clientVerified")).not.toBeInTheDocument()
})

it("restores from the latest managed file revision", async () => {
  api.gatewayClientStatus.mockResolvedValue({
    ...report,
    clients: [
      {
        ...report.clients[0],
        state: "configured",
        revision: "applied-version",
        modelAlias: "fast",
        connectionVerified: true,
      },
    ],
  })
  const user = userEvent.setup()
  render(<GatewayClientConnections primaryAlias="fast" running accountGeneration={3} />)
  await user.click(await screen.findByRole("button", { name: "clientRestore:clientClaudeCode" }))
  await waitFor(() =>
    expect(api.gatewayClientRollback).toHaveBeenCalledWith({
      client: "claude-code",
      expectedRevision: "applied-version",
      ownerAccountId: "owner",
      accountGeneration: 3,
    })
  )
})

it("toggles pre-apply config diff preview with Rust-accurate Gemini env keys", async () => {
  const user = userEvent.setup()
  jest.mocked(api.gatewayClientStatus).mockResolvedValueOnce({
    ownerAccountId: "owner",
    accountGeneration: 3,
    clients: [
      {
        client: "gemini",
        installed: true,
        path: "/home/.gemini/settings.json",
        sourcePaths: ["/home/.gemini/settings.json", "/home/.gemini/.env"],
        revision: "rev-1",
        state: "drifted",
        modelAlias: "fast",
        helperAlias: null,
        endpoint: "http://127.0.0.1:47823",
        backupPaths: ["/bak"],
        connectionVerified: false,
        supportsHelper: false,
        errorCode: null,
      },
    ],
  })
  render(
    <GatewayClientConnections
      primaryAlias="fast"
      origin="http://127.0.0.1:47823"
      running
      accountGeneration={3}
    />
  )

  expect(await screen.findByText("clientDriftNotice")).toBeInTheDocument()
  await user.click(screen.getByTestId("gateway-client-diff-toggle-gemini"))
  const diff = screen.getByTestId("gateway-client-diff-gemini")
  expect(diff).toHaveTextContent("GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:47823")
  expect(diff).not.toHaveTextContent("/v1beta")
})

it("includes Codex subagent helper and omits OpenCode small_model when supportsHelper is false", async () => {
  const user = userEvent.setup()
  jest.mocked(api.gatewayClientStatus).mockResolvedValueOnce({
    ownerAccountId: "owner",
    accountGeneration: 3,
    clients: [
      {
        client: "codex",
        installed: true,
        path: "/home/.codex/config.toml",
        sourcePaths: ["/home/.codex/config.toml"],
        revision: "rev-1",
        state: "unmanaged",
        modelAlias: null,
        helperAlias: null,
        endpoint: null,
        backupPaths: [],
        connectionVerified: false,
        supportsHelper: true,
        errorCode: null,
      },
      {
        client: "opencode",
        installed: true,
        path: "/home/.config/opencode/opencode.json",
        sourcePaths: ["/home/.config/opencode/opencode.json"],
        revision: "rev-2",
        state: "unmanaged",
        modelAlias: null,
        helperAlias: null,
        endpoint: null,
        backupPaths: [],
        connectionVerified: false,
        supportsHelper: false,
        errorCode: null,
      },
    ],
  })
  render(
    <GatewayClientConnections
      primaryAlias="powerful"
      helperAlias="fast"
      origin="http://127.0.0.1:47823"
      running
      accountGeneration={3}
    />
  )

  await user.click(await screen.findByTestId("gateway-client-diff-toggle-codex"))
  expect(screen.getByTestId("gateway-client-diff-codex")).toHaveTextContent(
    'agents.default_subagent_model = "fast"'
  )

  await user.click(screen.getByTestId("gateway-client-diff-toggle-opencode"))
  expect(screen.getByTestId("gateway-client-diff-opencode")).not.toHaveTextContent("small_model")
})

it("handles refresh button, error states, and Claude Code diff preview with helper", async () => {
  const user = userEvent.setup()
  jest.mocked(api.gatewayClientStatus).mockResolvedValueOnce({
    ownerAccountId: "owner",
    accountGeneration: 3,
    clients: [
      {
        client: "claude-code",
        installed: true,
        path: "/home/.claude/settings.json",
        sourcePaths: ["/home/.claude/settings.json"],
        revision: "rev-1",
        state: "unmanaged",
        modelAlias: null,
        helperAlias: null,
        endpoint: null,
        backupPaths: [],
        connectionVerified: false,
        supportsHelper: true,
        errorCode: "gateway_client_key_unavailable",
      },
    ],
  })
  render(
    <GatewayClientConnections
      primaryAlias="powerful"
      helperAlias="fast"
      origin="http://127.0.0.1:47823"
      running
      accountGeneration={3}
    />
  )

  expect(await screen.findByText("clientKeyUnavailable")).toBeInTheDocument()
  await user.click(screen.getByTestId("gateway-client-diff-toggle-claude-code"))
  expect(screen.getByTestId("gateway-client-diff-claude-code")).toHaveTextContent(
    'ANTHROPIC_DEFAULT_HAIKU_MODEL = "fast"'
  )

  jest.mocked(api.gatewayClientStatus).mockRejectedValueOnce(new Error("read failed"))
  await user.click(screen.getByRole("button", { name: "clientRefresh" }))
  expect(await screen.findByText("clientConnectionFailed")).toBeInTheDocument()
})
