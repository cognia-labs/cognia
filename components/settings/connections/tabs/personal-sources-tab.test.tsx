/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { PersonalDataSourceHealth } from "@/lib/integrations/personal-sources/health-probe"
import type { PersonalDataSourceId } from "@/lib/integrations/personal-sources/presets"
import { PersonalSourcesTab } from "./personal-sources-tab"

const mockProbe = jest.fn()
const mockUpsertMcp = jest.fn()
const mockFindMcp = jest.fn()
const mockSetEnabled = jest.fn()
const mockGetSettings = jest.fn()
const mockSaveRadar = jest.fn()

const mockReads = jest.fn()
jest.mock("@/lib/radar/source-reads", () => ({ lastSourceReads: () => mockReads() }))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/lib/db/settings", () => ({
  getSettings: (...args: unknown[]) => mockGetSettings(...args),
}))
jest.mock("@/lib/radar/radar-cron-bridge", () => ({
  saveRadarSettings: (...args: unknown[]) => mockSaveRadar(...args),
}))

jest.mock("@/lib/integrations/personal-sources/health-probe", () => ({
  probePersonalDataSource: (...args: unknown[]) => mockProbe(...args),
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

const FOUND: Record<PersonalDataSourceId, PersonalDataSourceHealth> = {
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
}
/** What a check finds from now on. */
let health = FOUND
const GMAIL_READY = {
  sourceId: "gmail",
  status: "ready",
  serverId: "mcp_gmail",
  checkedAt: 2,
} as const
const status = (id: PersonalDataSourceId) =>
  screen.getByTestId(`personal-source-status-${id}`).getAttribute("data-status")

beforeEach(() => {
  jest.clearAllMocks()
  mockFindMcp.mockResolvedValue(undefined)
  mockGetSettings.mockResolvedValue({
    attentionRadar: { enabled: true, windowDays: 14, externalSources: {} },
  })
  mockSaveRadar.mockResolvedValue({ action: "skipped" })
  health = { ...FOUND }
  mockReads.mockResolvedValue({})
  mockProbe.mockImplementation(async (id: PersonalDataSourceId) => health[id])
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
    health.gmail = GMAIL_READY
    fireEvent.click(screen.getByTestId("personal-source-save-gmail"))

    await waitFor(() => {
      expect(mockUpsertMcp).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceId: "gmail",
          command: "npx",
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
      expect(mockSaveRadar).toHaveBeenCalledWith(
        { externalSources: { lark: true } },
        expect.objectContaining({ assertActive: expect.any(Function) }),
        { localAuthorization: LOCAL_PERSON_RUN }
      )
    })
  })

  it("shows localized saveFailed instead of raw storage error messages on Radar toggle failure (Wave 7 #10)", async () => {
    mockSaveRadar.mockRejectedValueOnce(new Error("IndexedDB quota exceeded raw detail"))
    render(<PersonalSourcesTab hostAvailable />)
    await screen.findByTestId("personal-source-radar-lark")
    fireEvent.click(screen.getByTestId("personal-source-radar-lark"))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    const msg = (toast.error as jest.Mock).mock.calls.at(-1)?.[0] as string
    expect(msg).not.toContain("IndexedDB quota exceeded raw detail")
    await waitFor(() => expect(screen.getByTestId("personal-source-radar-lark")).not.toBeChecked())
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
    mockReads.mockResolvedValue({
      lark: { readAt: 100, gap: { at: 200, reason: "failed", partial: false } },
    })
    render(<PersonalSourcesTab hostAvailable />)
    const lark = await screen.findByTestId("personal-source-last-read-lark")
    await waitFor(() => expect(lark).toHaveTextContent(/Last attempt .* failed: it gave no usable/))
    expect(lark).toHaveTextContent(/Last read in full for a report:/)
    expect(screen.getByTestId("personal-source-last-read-gmail")).toHaveTextContent(
      "No report has read this source in full yet."
    )
    expect(screen.queryByTestId("personal-source-last-read-outlook")).toBeNull()
  })

  // B13: opening the page used to try the person's calendar and tasks by itself.
  it("only looks when it opens, and reads as the person when they ask to verify", async () => {
    render(<PersonalSourcesTab hostAvailable />)
    await waitFor(() => expect(status("lark")).toBe("ready"))
    expect(mockProbe.mock.calls.map(([id, options]) => [id, options])).toEqual(
      ["lark", "gmail", "google-calendar", "outlook"].map((id) => [
        id,
        { hostAvailable: true, passive: true },
      ])
    )
    fireEvent.click(screen.getByTestId("personal-source-probe-lark"))
    await waitFor(() =>
      expect(mockProbe).toHaveBeenLastCalledWith("lark", {
        hostAvailable: true,
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      })
    )
  })

  it("does not let an earlier check write over what is known since", async () => {
    let finish!: (found: PersonalDataSourceHealth) => void
    mockProbe.mockImplementation(async (id: PersonalDataSourceId, { passive }) =>
      id === "gmail" && passive ? new Promise((resolve) => (finish = resolve)) : health[id]
    )
    mockSetEnabled.mockResolvedValue(true)
    render(<PersonalSourcesTab hostAvailable />)
    await waitFor(() => expect(status("lark")).toBe("ready"))
    health.gmail = { sourceId: "gmail", status: "disabled", checkedAt: 3 }
    fireEvent.click(screen.getByTestId("personal-source-enable-gmail"))
    await waitFor(() => expect(status("gmail")).toBe("disabled"))
    await act(async () => finish(GMAIL_READY))
    expect(status("gmail")).toBe("disabled")
  })

  // B12: the line on the page is not all there is to the arguments of a server.
  it("keeps the arguments of a server unless they were edited here", async () => {
    mockFindMcp.mockImplementation(async (id) =>
      id === "gmail"
        ? {
            id: "mcp_gmail",
            enabled: true,
            config: { command: "node", args: ["/My Tools/mail.js", { secretRef: "x" }] },
          }
        : undefined
    )
    // The health of a server that is slow to start is not known yet.
    mockProbe.mockImplementation(() => new Promise(() => undefined))
    render(<PersonalSourcesTab hostAvailable />)
    const line = await screen.findByDisplayValue('"/My Tools/mail.js"')
    fireEvent.click(screen.getByTestId("personal-source-save-gmail"))
    await waitFor(() => expect(mockUpsertMcp).toHaveBeenCalledTimes(1))
    expect(mockUpsertMcp.mock.calls[0][0]).not.toHaveProperty("args")
    fireEvent.change(line, { target: { value: '"/My Tools/mail.js" --verbose' } })
    await waitFor(() => expect(screen.getByTestId("personal-source-save-gmail")).toBeEnabled())
    fireEvent.click(screen.getByTestId("personal-source-save-gmail"))
    await waitFor(() => expect(mockUpsertMcp).toHaveBeenCalledTimes(2))
    expect(mockUpsertMcp.mock.calls[1][0].args).toEqual(["/My Tools/mail.js", "--verbose"])
  })

  // B01
  it("says that an account switch kept it from being saved", async () => {
    mockUpsertMcp.mockImplementation(async ({ scope }) => {
      await act(async () => activateAccountDatabase("acct_sources_b"))
      scope.assertActive()
    })
    try {
      render(<PersonalSourcesTab hostAvailable />)
      fireEvent.click(screen.getByTestId("personal-source-save-gmail"))
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith(
          expect.stringContaining("The account changed before Gmail was fully saved")
        )
      )
      expect(toast.success).not.toHaveBeenCalled()
    } finally {
      await act(async () => clearAccountDatabaseSelection())
    }
  })
})
