/** @jest-environment jsdom */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import { RECOVERY_ORDER, type RecoveryStateV1 } from "@cognia/logging"
import messages from "@/i18n/messages/en.json"
import zhMessages from "@/i18n/messages/zh-CN.json"
import { KNOWN_RECOVERY_REASON_CODES } from "@/lib/recovery/probes"

import { SAFE_MODE_SUBSYSTEMS, SafeModeShell } from "./safe-mode-shell"

jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => false) }))
const mockOpenLogs = jest.fn(async () => true)
const mockOpenCrashes = jest.fn(async () => true)
jest.mock("@/lib/native/native-logging", () => ({
  openNativeLogDirectory: () => mockOpenLogs(),
}))
jest.mock("@/lib/native/crash-reports", () => ({
  openCrashReportDir: () => mockOpenCrashes(),
}))
const isTauriMock = (jest.requireMock("@/lib/tauri") as { isTauri: jest.Mock }).isTauri
const minimize = jest.fn().mockResolvedValue(undefined)
const toggleMaximize = jest.fn().mockResolvedValue(undefined)
const close = jest.fn().mockResolvedValue(undefined)
jest.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    minimize,
    toggleMaximize,
    close,
    isMaximized: async () => false,
    onResized: async () => () => {},
  }),
}))

beforeEach(() => {
  jest.clearAllMocks()
  isTauriMock.mockReturnValue(false)
})

function state(overrides: Partial<RecoveryStateV1> = {}): RecoveryStateV1 {
  return {
    schemaVersion: 1,
    buildId: "build-2026-08-01-01",
    mode: "safe",
    unhealthyStarts: [1, 2],
    checkpoints: RECOVERY_ORDER.map((subsystem) => ({ subsystem, status: "pending" as const })),
    rendererReload: {},
    childRestarts: {},
    disabledSubsystems: [],
    rendererAlive: false,
    audit: [],
    ...overrides,
  }
}

function renderShell(props: Partial<React.ComponentProps<typeof SafeModeShell>> = {}) {
  const onRetry = props.onRetry ?? jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <SafeModeShell
        state={props.state === undefined ? state() : props.state}
        probing={props.probing ?? false}
        onRetry={onRetry}
        secretStoreNotice={props.secretStoreNotice}
        startupCard={props.startupCard}
        awaitingChoice={props.awaitingChoice}
      />
    </NextIntlClientProvider>
  )
  return { onRetry }
}

describe("SafeModeShell", () => {
  it("keeps Windows window controls usable while recovery is probing", async () => {
    isTauriMock.mockReturnValue(true)
    Object.defineProperty(navigator, "platform", { configurable: true, value: "Win32" })
    const user = userEvent.setup()
    renderShell({ probing: true })
    await waitFor(() =>
      expect(screen.getByRole("button", { name: messages.desktop.titleBar.close })).toBeEnabled()
    )
    await user.click(screen.getByRole("button", { name: messages.desktop.titleBar.minimize }))
    await user.click(screen.getByRole("button", { name: messages.desktop.titleBar.maximize }))
    await user.click(screen.getByRole("button", { name: messages.desktop.titleBar.close }))
    expect(minimize).toHaveBeenCalledTimes(1)
    expect(toggleMaximize).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("safe-mode-window-bar")).toHaveAttribute("data-tauri-drag-region")
  })

  it("explains why the app is in diagnostics mode", () => {
    renderShell()
    expect(screen.getByRole("heading", { name: messages.safeMode.title })).toBeInTheDocument()
    expect(screen.getByText(messages.safeMode.description)).toBeInTheDocument()
  })

  it("lists every recovery group in order", () => {
    renderShell()
    for (const subsystem of SAFE_MODE_SUBSYSTEMS) {
      const label =
        messages.safeMode.subsystem[subsystem as keyof typeof messages.safeMode.subsystem]
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    expect(SAFE_MODE_SUBSYSTEMS).toEqual([...RECOVERY_ORDER])
  })

  it("names the suspected subsystem and its reason code", () => {
    renderShell({
      state: state({
        suspectSubsystem: "plugins",
        suspectReasonCode: "plugins.manifest_invalid",
      }),
    })
    expect(screen.getByText(messages.safeMode.suspect.title)).toBeInTheDocument()
    expect(screen.getByText("plugins.manifest_invalid")).toBeInTheDocument()
  })

  it("says so when no single subsystem was identified", () => {
    renderShell({
      state: state({ suspectReasonCode: "renderer.reload_budget_exhausted" }),
    })
    expect(screen.getByText(messages.safeMode.suspect.unknownSubsystem)).toBeInTheDocument()
  })

  it("hides the suspect card when nothing is suspected", () => {
    renderShell()
    expect(screen.queryByText(messages.safeMode.suspect.title)).not.toBeInTheDocument()
  })

  it("offers retry and keep-off only for a failed group", async () => {
    const user = userEvent.setup()
    const { onRetry } = renderShell({
      state: state({
        checkpoints: [
          { subsystem: "database", status: "passed" },
          { subsystem: "plugins", status: "failed", reasonCode: "plugins.manifest_invalid" },
          { subsystem: "sidecar", status: "skipped", reasonCode: "blocked_by.plugins" },
        ],
      }),
    })

    const retryButtons = screen.getAllByRole("button", { name: messages.safeMode.actions.retry })
    expect(retryButtons).toHaveLength(1)

    await user.click(retryButtons[0])
    expect(onRetry).toHaveBeenCalledWith("plugins", "retry")

    await user.click(screen.getByRole("button", { name: messages.safeMode.actions.keepDisabled }))
    expect(onRetry).toHaveBeenCalledWith("plugins", "keep-disabled")
  })

  it("offers retry — but not keep-off — for a group already kept off", () => {
    renderShell({
      state: state({
        disabledSubsystems: ["plugins"],
        checkpoints: [{ subsystem: "plugins", status: "skipped" }],
      }),
    })
    expect(screen.getByText(messages.safeMode.status.disabled)).toBeInTheDocument()
    expect(
      screen.getByRole("button", { name: messages.safeMode.actions.retry })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: messages.safeMode.actions.keepDisabled })
    ).not.toBeInTheDocument()
  })

  it.each(["sidecar", undefined] as const)(
    "offers one safe continuation for a cold boot with suspect %s",
    async (suspectSubsystem) => {
      const user = userEvent.setup()
      const { onRetry } = renderShell({ state: state({ suspectSubsystem }) })
      const retry = screen.getByRole("button", { name: messages.safeMode.actions.retry })
      expect(
        screen.queryByRole("button", { name: messages.safeMode.actions.keepDisabled })
      ).not.toBeInTheDocument()
      await user.click(retry)
      expect(onRetry).toHaveBeenCalledWith(suspectSubsystem ?? "database", "retry")
    }
  )

  it("does not offer pending continuation past an existing failure", () => {
    renderShell({
      state: state({
        checkpoints: [
          { subsystem: "database", status: "failed" },
          { subsystem: "plugins", status: "pending" },
        ],
      }),
    })
    expect(screen.getAllByRole("button", { name: messages.safeMode.actions.retry })).toHaveLength(1)
  })

  it("disables pending continuation while probes run", () => {
    renderShell({ probing: true, state: state({ suspectSubsystem: "sidecar" }) })
    expect(screen.getByRole("button", { name: messages.safeMode.actions.retry })).toBeDisabled()
  })

  it("disables the actions while probes are running", () => {
    renderShell({
      probing: true,
      state: state({ checkpoints: [{ subsystem: "plugins", status: "failed" }] }),
    })
    expect(screen.getByRole("button", { name: messages.safeMode.actions.retry })).toBeDisabled()
  })

  it("labels the running indicator for assistive technology", () => {
    renderShell({ probing: true })
    expect(screen.getByLabelText(messages.safeMode.checkpoints.running)).toBeInTheDocument()
  })

  // The gate renders this shell for every route, so a link would change the
  // address and leave the person here. It opens folders instead.
  it("opens the log and crash folders instead of linking to pages it cannot leave for", async () => {
    const user = userEvent.setup()
    renderShell()
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: messages.safeMode.available.logsFolder }))
    await user.click(screen.getByRole("button", { name: messages.safeMode.available.crashFolder }))
    expect(mockOpenLogs).toHaveBeenCalledTimes(1)
    expect(mockOpenCrashes).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(screen.getByText(messages.safeMode.available.afterStart)).toBeInTheDocument()
  })

  it("says so when a folder could not be opened", async () => {
    const user = userEvent.setup()
    mockOpenLogs.mockResolvedValueOnce(false)
    renderShell()
    await user.click(screen.getByRole("button", { name: messages.safeMode.available.logsFolder }))
    expect(await screen.findByRole("alert")).toHaveTextContent(
      messages.safeMode.available.openFailed
    )
  })

  describe("keep-off says what it does (ADR-0260 D9)", () => {
    const failed = (subsystem: (typeof RECOVERY_ORDER)[number]) =>
      state({ checkpoints: [{ subsystem, status: "failed" }] })

    it.each(["plugins", "sidecar"] as const)("keeps %s off", async (subsystem) => {
      const user = userEvent.setup()
      const { onRetry } = renderShell({ state: failed(subsystem) })
      await user.click(screen.getByRole("button", { name: messages.safeMode.actions.keepDisabled }))
      expect(onRetry).toHaveBeenCalledWith(subsystem, "keep-disabled")
    })

    it.each(["connectors", "workflow", "external-agent"] as const)(
      "only skips the %s check, and says so",
      async (subsystem) => {
        const user = userEvent.setup()
        const { onRetry } = renderShell({ state: failed(subsystem) })
        expect(
          screen.queryByRole("button", { name: messages.safeMode.actions.keepDisabled })
        ).not.toBeInTheDocument()
        await user.click(screen.getByRole("button", { name: messages.safeMode.actions.skipCheck }))
        expect(onRetry).toHaveBeenCalledWith(subsystem, "keep-disabled")
      }
    )

    it("labels a skipped check apart from a subsystem kept off", () => {
      renderShell({
        state: state({
          disabledSubsystems: ["plugins", "workflow"],
          checkpoints: [
            { subsystem: "plugins", status: "skipped" },
            { subsystem: "workflow", status: "skipped" },
          ],
        }),
      })
      expect(screen.getByText(messages.safeMode.status.disabled)).toBeInTheDocument()
      expect(screen.getByText(messages.safeMode.status.checkSkipped)).toBeInTheDocument()
    })

    it("never offers to run without the database", () => {
      renderShell({ state: failed("database") })
      expect(
        screen.getByRole("button", { name: messages.safeMode.actions.retry })
      ).toBeInTheDocument()
      expect(
        screen.queryByRole("button", { name: messages.safeMode.actions.keepDisabled })
      ).not.toBeInTheDocument()
      expect(
        screen.queryByRole("button", { name: messages.safeMode.actions.skipCheck })
      ).not.toBeInTheDocument()
    })
  })

  it("renders the gate's startup card above the suspect", () => {
    renderShell({
      state: state({ suspectSubsystem: "plugins" }),
      startupCard: <p data-testid="startup-card">start</p>,
    })
    const card = screen.getByTestId("startup-card")
    const suspect = screen.getByText(messages.safeMode.suspect.title)
    expect(card.compareDocumentPosition(suspect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it("leaves starting to the startup card while the gate waits for a choice", () => {
    renderShell({ state: state(), awaitingChoice: true })
    expect(
      screen.queryByRole("button", { name: messages.safeMode.actions.retry })
    ).not.toBeInTheDocument()
  })

  it("still offers a failed check's retry while the gate waits for a choice", () => {
    renderShell({
      state: state({ checkpoints: [{ subsystem: "workflow", status: "failed" }] }),
      awaitingChoice: true,
    })
    expect(
      screen.getByRole("button", { name: messages.safeMode.actions.retry })
    ).toBeInTheDocument()
  })

  it("shows the build the failure belongs to", () => {
    renderShell()
    expect(screen.getByText(/build-2026-08-01-01/)).toBeInTheDocument()
  })

  it("renders without state rather than crashing the last screen the user has", () => {
    renderShell({ state: null })
    expect(screen.getByText(messages.safeMode.checkpoints.empty)).toBeInTheDocument()
    expect(screen.queryByText(/build-/)).not.toBeInTheDocument()
  })

  it("renders the gate's secure-storage notice above the checkpoints", () => {
    renderShell({ secretStoreNotice: <p data-testid="secret-notice">locked</p> })
    const notice = screen.getByTestId("secret-notice")
    const checkpoints = screen.getByText(messages.safeMode.checkpoints.title)
    expect(
      notice.compareDocumentPosition(checkpoints) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it("localizes known failure reason codes and replaces blocked_by codes with readable text", async () => {
    const user = userEvent.setup()
    renderShell({
      state: state({
        suspectSubsystem: "plugins",
        suspectReasonCode: "plugins.probe_threw",
        checkpoints: [
          { subsystem: "database", status: "passed" },
          { subsystem: "plugins", status: "failed", reasonCode: "plugins.probe_threw" },
          { subsystem: "sidecar", status: "skipped", reasonCode: "blocked_by.plugins" },
          { subsystem: "connectors", status: "skipped", reasonCode: "blocked_by.plugins" },
        ],
      }),
    })

    // Human-readable localized fault title appears in both suspect banner and failed row.
    expect(
      screen.getAllByText(messages.safeMode.reasons.pluginsProbeThrew.title).length
    ).toBeGreaterThanOrEqual(2)
    // Downstream skipped rows show plain language instead of raw blocked_by badges.
    expect(screen.getAllByText("Waiting for Plugins to pass")).toHaveLength(2)
    expect(screen.queryByText("blocked_by.plugins")).not.toBeInTheDocument()

    // Expanding the failed row reveals downstream impact and toggles cleanly.
    const detailsBtn = screen.getByRole("button", { name: messages.safeMode.checkpoints.details })
    expect(detailsBtn).toHaveAttribute("aria-expanded", "false")
    await user.click(detailsBtn)
    expect(
      screen.getByText("2 downstream checks are paused until Plugins passes.")
    ).toBeInTheDocument()
    const hideBtn = screen.getByRole("button", { name: messages.safeMode.checkpoints.hideDetails })
    expect(hideBtn).toHaveAttribute("aria-expanded", "true")
    await user.click(hideBtn)
    expect(
      screen.queryByText("2 downstream checks are paused until Plugins passes.")
    ).not.toBeInTheDocument()
  })

  it("renders unknown future reason codes safely without crashing", () => {
    renderShell({
      state: state({
        suspectSubsystem: "workflow",
        suspectReasonCode: "workflow.future_reason",
        checkpoints: [
          { subsystem: "workflow", status: "failed", reasonCode: "workflow.future_reason" },
        ],
      }),
    })
    expect(screen.getAllByText("workflow.future_reason")).toHaveLength(2)
  })

  it("ships both English and Simplified Chinese copy for every known recovery reason code", () => {
    const keys = new Set(Object.values(KNOWN_RECOVERY_REASON_CODES))
    for (const key of keys) {
      const enEntry = messages.safeMode.reasons[key as keyof typeof messages.safeMode.reasons] as
        { title: string; hint: string } | undefined
      const zhEntry = zhMessages.safeMode.reasons[
        key as keyof typeof zhMessages.safeMode.reasons
      ] as { title: string; hint: string } | undefined
      expect(enEntry?.title).toBeTruthy()
      expect(enEntry?.hint).toBeTruthy()
      expect(zhEntry?.title).toBeTruthy()
      expect(zhEntry?.hint).toBeTruthy()
      expect(zhEntry?.title).not.toBe(enEntry?.title)
    }
  })

  it("copies a PII-free diagnostic summary and announces failure when clipboard is unavailable", async () => {
    const user = userEvent.setup()
    const writeText = jest.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    renderShell({
      state: state({
        suspectSubsystem: "plugins",
        suspectReasonCode: "plugins.probe_threw",
      }),
    })

    await user.click(screen.getByRole("button", { name: messages.safeMode.available.copySummary }))
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText.mock.calls[0][0]).toContain("build: build-2026-08-01-01")
    expect(writeText.mock.calls[0][0]).toContain("suspect: plugins / plugins.probe_threw")
    expect(
      screen.getByRole("button", { name: messages.safeMode.available.copiedSummary })
    ).toBeInTheDocument()

    writeText.mockRejectedValueOnce(new Error("denied"))
    await user.click(
      screen.getByRole("button", { name: messages.safeMode.available.copiedSummary })
    )
    expect(await screen.findByRole("alert")).toHaveTextContent(
      messages.safeMode.available.copyFailed
    )
  })

  it("shows live checking status on the active pending checkpoint while probing", () => {
    renderShell({
      probing: true,
      state: state({
        checkpoints: [
          { subsystem: "database", status: "passed" },
          { subsystem: "plugins", status: "pending" },
          { subsystem: "sidecar", status: "pending" },
        ],
      }),
    })
    expect(screen.getAllByText(messages.safeMode.checkpoints.checking)).toHaveLength(1)
  })

  it("explains the difference between retry and keep-off inside expanded failure details", async () => {
    const user = userEvent.setup()
    renderShell({
      state: state({
        suspectSubsystem: "plugins",
        suspectReasonCode: "plugins.probe_threw",
        checkpoints: [
          { subsystem: "database", status: "passed" },
          { subsystem: "plugins", status: "failed", reasonCode: "plugins.probe_threw" },
        ],
      }),
    })
    await user.click(screen.getByRole("button", { name: messages.safeMode.checkpoints.details }))
    expect(screen.getByText(messages.safeMode.checkpoints.actionGuideHeld)).toBeInTheDocument()
    // Hint is already visible in the suspect banner above; expanded details should not duplicate it.
    expect(screen.getAllByText(messages.safeMode.reasons.pluginsProbeThrew.hint)).toHaveLength(1)
  })
})
