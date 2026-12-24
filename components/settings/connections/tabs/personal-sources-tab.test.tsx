/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { PersonalSourcesTab } from "./personal-sources-tab"

const mockProbeAll = jest.fn()
const mockProbeOne = jest.fn()
const mockUpsertMcp = jest.fn()
const mockFindMcp = jest.fn()
const mockSetEnabled = jest.fn()
const mockGetSettings = jest.fn()
const mockSaveSettings = jest.fn()

const mockReads = jest.fn()
jest.mock("@/lib/radar/source-reads", () => ({ lastSourceReads: () => mockReads() }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/lib/db/settings", () => ({
  getSettings: (...args: unknown[]) => mockGetSettings(...args),
  saveSettings: (...args: unknown[]) => mockSaveSettings(...args),
}))

jest.mock("@/lib/integrations/personal-sources/health-probe", () => ({
  probeAllPersonalDataSources: (...args: unknown[]) => mockProbeAll(...args),
  probePersonalDataSource: (...args: unknown[]) => mockProbeOne(...args),
}))

jest.mock("@/lib/integrations/personal-sources/presets", () => {
  const actual = jest.requireActual("@/lib/integrations/personal-sources/presets")
  return {
    ...actual,
    findPersonalSourceMcpServer: (...args: unknown[]) => mockFindMcp(...args),
    upsertPersonalSourceMcpServer: (...args: unknown[]) => mockUpsertMcp(...args),
    setPersonalSourceEnabled: (...args: unknown[]) => mockSetEnabled(...args),
  }
})

beforeEach(() => {
  jest.clearAllMocks()
  mockFindMcp.mockResolvedValue(undefined)
  mockGetSettings.mockResolvedValue({
    attentionRadar: { enabled: true, windowDays: 14, externalSources: {} },
  })
  mockSaveSettings.mockResolvedValue(undefined)
  mockReads.mockResolvedValue({})
  mockProbeAll.mockResolvedValue({
    lark: {
      sourceId: "lark",
      status: "ready",
      detectedVersion: "1.0.98",
      verifiedTools: ["lark.calendar.agenda_today", "lark.task.list_my_tasks"],
      checkedAt: 1,
    },
    gmail: { sourceId: "gmail", status: "unconfigured", checkedAt: 1 },
    "google-calendar": {
      sourceId: "google-calendar",
      status: "missing_tools",
      detail: "Missing required read-only tools: list-events",
      checkedAt: 1,
    },
    outlook: { sourceId: "outlook", status: "reauth_required", detail: "HTTP_401", checkedAt: 1 },
  })
  mockProbeOne.mockResolvedValue({
    sourceId: "gmail",
    status: "ready",
    serverId: "mcp_gmail",
    checkedAt: 2,
  })
  mockUpsertMcp.mockResolvedValue({ id: "mcp_gmail", enabled: true })
})

describe("PersonalSourcesTab (F7)", () => {
  it("renders all four personal data source cards with probed health statuses and saves Gmail MCP credentials", async () => {
    render(<PersonalSourcesTab hostAvailable />)

    await waitFor(() => {
      expect(screen.getByTestId("personal-source-status-lark")).toHaveAttribute(
        "data-status",
        "ready"
      )
    })
    expect(screen.getByTestId("personal-source-status-gmail")).toHaveAttribute(
      "data-status",
      "unconfigured"
    )
    expect(screen.getByTestId("personal-source-status-outlook")).toHaveAttribute(
      "data-status",
      "reauth_required"
    )

    expect(screen.getByTestId("personal-source-auth-cmd-gmail")).toHaveTextContent(
      "npx -y @gongrzhe/server-gmail-autoauth-mcp auth"
    )
    fireEvent.change(screen.getByTestId("personal-source-config-env-gmail"), {
      target: { value: "/Users/me/.gmail-mcp/gcp-oauth.keys.json" },
    })
    fireEvent.click(screen.getByTestId("personal-source-save-gmail"))

    await waitFor(() => {
      expect(mockUpsertMcp).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceId: "gmail",
          command: "npx",
          args: ["-y", "@gongrzhe/server-gmail-autoauth-mcp"],
          configEnvValue: "/Users/me/.gmail-mcp/gcp-oauth.keys.json",
          enabled: true,
        })
      )
    })

    // Outlook exposes keyring bearer token input under MS365_MCP_OAUTH_TOKEN + CLI login hint.
    expect(screen.getByTestId("personal-source-auth-cmd-outlook")).toHaveTextContent(
      "npx -y @softeria/ms-365-mcp-server --login"
    )
    fireEvent.change(screen.getByTestId("personal-source-secret-outlook"), {
      target: { value: "outlook-bearer-token" },
    })
    fireEvent.click(screen.getByTestId("personal-source-save-outlook"))
    await waitFor(() => {
      expect(mockUpsertMcp).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceId: "outlook",
          secretValue: "outlook-bearer-token",
          enabled: true,
        })
      )
    })
    await waitFor(() => {
      expect(screen.getByTestId("personal-source-status-gmail")).toHaveAttribute(
        "data-status",
        "ready"
      )
    })
  })

  it("shows the host-required notice and disables mutations when hostAvailable is false", async () => {
    mockProbeAll.mockResolvedValue({
      lark: { sourceId: "lark", status: "desktop_required", checkedAt: 1 },
      gmail: { sourceId: "gmail", status: "desktop_required", checkedAt: 1 },
      "google-calendar": { sourceId: "google-calendar", status: "desktop_required", checkedAt: 1 },
      outlook: { sourceId: "outlook", status: "desktop_required", checkedAt: 1 },
    })
    render(<PersonalSourcesTab hostAvailable={false} />)
    expect(await screen.findByTestId("personal-sources-host-required")).toBeInTheDocument()
    expect(screen.getByTestId("personal-source-save-gmail")).toBeDisabled()
  })

  it("persists per-source Attention Radar opt-in toggles and displays missing_tools/verified status (F6, F7)", async () => {
    render(<PersonalSourcesTab hostAvailable />)
    await waitFor(() => {
      expect(screen.getByTestId("personal-source-status-google-calendar")).toHaveAttribute(
        "data-status",
        "missing_tools"
      )
    })
    expect(screen.getByTestId("personal-source-verified-tools-lark")).toBeInTheDocument()

    fireEvent.click(screen.getByTestId("personal-source-radar-lark"))
    await waitFor(() => {
      expect(mockSaveSettings).toHaveBeenCalledWith(
        {
          attentionRadar: expect.objectContaining({
            externalSources: expect.objectContaining({ lark: true }),
          }),
        },
        expect.objectContaining({ scope: expect.anything() })
      )
    })
  })

  it("shows localized saveFailed instead of raw storage error messages on Radar toggle failure (Wave 7 #10)", async () => {
    const { toast } = await import("sonner")
    mockSaveSettings.mockRejectedValueOnce(new Error("IndexedDB quota exceeded raw detail"))
    render(<PersonalSourcesTab hostAvailable />)
    await screen.findByTestId("personal-source-radar-lark")
    fireEvent.click(screen.getByTestId("personal-source-radar-lark"))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    const msg = (toast.error as jest.Mock).mock.calls.at(-1)?.[0] as string
    expect(msg).not.toContain("IndexedDB quota exceeded raw detail")
  })

  // R08: tools that were found can still refuse the first real request.
  it("shows the last real read next to a source reports use", async () => {
    mockGetSettings.mockResolvedValue({
      attentionRadar: {
        enabled: true,
        windowDays: 14,
        externalSources: { lark: true, gmail: true },
      },
    })
    mockReads.mockResolvedValue({ lark: { readAt: 100, failure: { at: 200, reason: "failed" } } })
    render(<PersonalSourcesTab hostAvailable />)
    const lark = await screen.findByTestId("personal-source-last-read-lark")
    await waitFor(() => expect(lark).toHaveTextContent(/Last attempt .* failed: it gave no usable/))
    expect(lark).toHaveTextContent(/Last read for a report:/)
    expect(screen.getByTestId("personal-source-last-read-gmail")).toHaveTextContent(
      "No report has read this source yet."
    )
    expect(screen.queryByTestId("personal-source-last-read-outlook")).toBeNull()
  })
})
