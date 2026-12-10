/** @jest-environment jsdom */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import type { StartupDecision, StartupStatus } from "@cognia/logging/startup-policy"
import messages from "@/i18n/messages/en.json"
import { __resetStartupPolicyForTesting } from "@/hooks/recovery/use-startup-policy"

import { SafeModeStartupCard } from "./safe-mode-startup-card"

const mockGetStartupStatus = jest.fn()
const mockApply = jest.fn()
const mockReset = jest.fn()
jest.mock("@/lib/tauri/recovery", () => ({
  getStartupStatus: (...args: unknown[]) => mockGetStartupStatus(...args),
  applyStartupPolicy: (...args: unknown[]) => mockApply(...args),
  resetStartupPolicy: (...args: unknown[]) => mockReset(...args),
}))

const m = messages.safeMode.startup

const DECISION: StartupDecision = {
  bootId: "",
  revision: 7,
  mode: "normal",
  skipUserPlugins: false,
  plugins: [],
  replaysHeld: false,
}

function status(
  policy: Partial<NonNullable<StartupStatus["policy"]>> = {},
  decision: Partial<StartupDecision> = {}
): StartupStatus {
  return {
    decision: { ...DECISION, ...decision },
    policy: { revision: 7, plugins: {}, audit: [], ...policy },
    path: "/p/startup-policy.json",
  }
}

function renderCard(props: Partial<React.ComponentProps<typeof SafeModeStartupCard>> = {}) {
  const onStart = props.onStart ?? jest.fn()
  render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
      <SafeModeStartupCard
        choiceRequired={props.choiceRequired ?? false}
        probing={props.probing ?? false}
        onStart={onStart}
      />
    </NextIntlClientProvider>
  )
  return { onStart }
}

describe("SafeModeStartupCard", () => {
  beforeEach(() => {
    __resetStartupPolicyForTesting()
    jest.clearAllMocks()
    mockGetStartupStatus.mockResolvedValue(status())
    mockApply.mockResolvedValue(undefined)
    mockReset.mockResolvedValue(undefined)
  })

  it("skips user plugins for the next start, then starts", async () => {
    const user = userEvent.setup()
    const { onStart } = renderCard({ choiceRequired: true })
    await user.click(await screen.findByRole("button", { name: m.actions.skipUserPlugins }))
    expect(mockApply).toHaveBeenCalledWith({ action: "skipUserPluginsOnce" }, 7)
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1))
  })

  it("does not start when the skip was refused", async () => {
    const user = userEvent.setup()
    mockApply.mockRejectedValue("revision conflict")
    const { onStart } = renderCard({ choiceRequired: true })
    await user.click(await screen.findByRole("button", { name: m.actions.skipUserPlugins }))
    expect(await screen.findByRole("alert")).toHaveTextContent("revision conflict")
    expect(onStart).not.toHaveBeenCalled()
  })

  it("starts normally without writing the policy", async () => {
    const user = userEvent.setup()
    const { onStart } = renderCard({ choiceRequired: true })
    expect(screen.getByText(m.unknownCause)).toBeInTheDocument()
    await user.click(await screen.findByRole("button", { name: m.actions.startNormally }))
    expect(onStart).toHaveBeenCalledTimes(1)
    expect(mockApply).not.toHaveBeenCalled()
  })

  it("offers no normal start when the cause is known", async () => {
    renderCard()
    await screen.findByRole("button", { name: m.actions.skipUserPlugins })
    expect(screen.queryByRole("button", { name: m.actions.startNormally })).not.toBeInTheDocument()
    expect(screen.getByText(m.description)).toBeInTheDocument()
  })

  it("offers no skip when this start already skips user plugins", async () => {
    mockGetStartupStatus.mockResolvedValue(
      status({}, { skipUserPlugins: true, skipUserPluginsReason: "oneShot" })
    )
    renderCard()
    await screen.findByText(m.audit.title)
    expect(
      screen.queryByRole("button", { name: m.actions.skipUserPlugins })
    ).not.toBeInTheDocument()
  })

  it("quarantines a suspect with the version its hold recorded, strongest first", async () => {
    const user = userEvent.setup()
    mockGetStartupStatus.mockResolvedValue(
      status({
        plugins: {
          older: { suspectAt: [1] },
          fault: {
            suspectAt: [1, 2],
            hold: {
              state: "pendingQuarantine",
              setAt: 2,
              entry: "automatic",
              reasonCode: "recovery.suspect",
              version: "1.2.0",
            },
          },
        },
      })
    )
    renderCard()
    const rows = await screen.findAllByRole("listitem")
    const suspects = rows.filter((row) => row.hasAttribute("data-plugin"))
    expect(suspects.map((row) => row.getAttribute("data-plugin"))).toEqual(["fault", "older"])
    expect(suspects[0]).toHaveTextContent(m.hold.pendingQuarantine)
    expect(suspects[1]).toHaveTextContent("Named by 1 failed start")

    const quarantine = screen.getAllByRole("button", { name: m.actions.quarantine })
    await user.click(quarantine[0])
    expect(mockApply).toHaveBeenCalledWith(
      { action: "quarantine", pluginId: "fault", version: "1.2.0" },
      7
    )
  })

  it("leaves safe boot", async () => {
    const user = userEvent.setup()
    mockGetStartupStatus.mockResolvedValue(
      status({ safeBoot: { reason: "operator", enteredAt: 1, entry: "cli" } })
    )
    renderCard()
    expect(await screen.findByText(m.safeBoot)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: m.actions.leaveSafeBoot }))
    expect(mockApply).toHaveBeenCalledWith({ action: "leaveSafeBoot" }, 7)
  })

  it("says work is paused and resumes it against the revision shown", async () => {
    const user = userEvent.setup()
    mockGetStartupStatus.mockResolvedValue(status({ replaysHeld: { since: 1, entry: "cli" } }))
    renderCard()
    expect(await screen.findByText(m.replaysHeld)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: m.actions.resumeTasks }))
    expect(mockApply).toHaveBeenCalledWith({ action: "resumeReplays" }, 7)
  })

  it("does not mention paused work while nothing is held", async () => {
    renderCard()
    await screen.findByText(m.audit.title)
    expect(screen.queryByText(m.replaysHeld)).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: m.actions.resumeTasks })).not.toBeInTheDocument()
  })

  it("moves an untrusted policy aside and offers nothing it cannot keep", async () => {
    const user = userEvent.setup()
    mockGetStartupStatus.mockResolvedValue({
      decision: {
        ...DECISION,
        mode: "minimal",
        skipUserPlugins: true,
        skipUserPluginsReason: "minimal",
      },
      unreadable: { kind: "parse", message: "bad" },
      path: "/p",
    })
    renderCard()
    expect(await screen.findByText(m.untrusted)).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: m.actions.skipUserPlugins })
    ).not.toBeInTheDocument()
    expect(screen.queryByText(m.audit.title)).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: m.actions.resetPolicy }))
    expect(mockReset).toHaveBeenCalledTimes(1)
  })

  it("lists the newest changes with where they came from", async () => {
    mockGetStartupStatus.mockResolvedValue(
      status({
        audit: [
          {
            at: Date.UTC(2026, 10, 20, 8, 0),
            entry: "tray",
            change: { kind: "skipUserPluginsOnce" },
            revisionAfter: 5,
          },
          {
            at: Date.UTC(2026, 10, 21, 9, 30),
            entry: "cli",
            actor: "max",
            change: { kind: "quarantined", pluginId: "fault" },
            revisionAfter: 6,
          },
        ],
      })
    )
    renderCard()
    const items = (await screen.findAllByRole("listitem")).map((item) => item.textContent)
    expect(items[0]).toContain("Quarantined fault")
    expect(items[0]).toContain("Command line · max")
    expect(items[1]).toContain(m.audit.change.skipUserPluginsOnce)
    expect(items[1]).toContain(m.audit.entry.tray)
  })

  it("says the audit is empty", async () => {
    renderCard()
    expect(await screen.findByText(m.audit.empty)).toBeInTheDocument()
  })

  it("still lets the person start when the policy cannot be read", async () => {
    const user = userEvent.setup()
    mockGetStartupStatus.mockResolvedValue(null)
    const { onStart } = renderCard({ choiceRequired: true })
    expect(await screen.findByText(m.unavailable)).toBeInTheDocument()
    expect(
      screen.queryByRole("button", { name: m.actions.skipUserPlugins })
    ).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: m.actions.startNormally }))
    expect(onStart).toHaveBeenCalledTimes(1)
  })

  it("renders nothing without a policy when no choice is needed", async () => {
    mockGetStartupStatus.mockResolvedValue(null)
    renderCard()
    await waitFor(() => expect(mockGetStartupStatus).toHaveBeenCalled())
    expect(screen.queryByTestId("safe-mode-startup")).not.toBeInTheDocument()
  })

  it("disables its actions while checks run", async () => {
    renderCard({ choiceRequired: true, probing: true })
    expect(await screen.findByRole("button", { name: m.actions.skipUserPlugins })).toBeDisabled()
    expect(screen.getByRole("button", { name: m.actions.startNormally })).toBeDisabled()
  })

  it("toggles non-empty recent changes open and closed", async () => {
    const user = userEvent.setup()
    mockGetStartupStatus.mockResolvedValue(
      status({
        audit: [
          {
            at: Date.UTC(2026, 10, 21, 9, 30),
            entry: "shell",
            change: { kind: "skipUserPluginsOnce" },
            revisionAfter: 6,
          },
        ],
      })
    )
    renderCard()
    expect(await screen.findByText(m.audit.change.skipUserPluginsOnce)).toBeInTheDocument()
    const collapseBtn = screen.getByRole("button", { name: m.audit.toggleHide })
    expect(collapseBtn).toHaveAttribute("aria-expanded", "true")
    await user.click(collapseBtn)
    expect(screen.queryByText(m.audit.change.skipUserPluginsOnce)).not.toBeInTheDocument()
    const expandBtn = screen.getByRole("button", { name: m.audit.toggleShow })
    expect(expandBtn).toHaveAttribute("aria-expanded", "false")
    await user.click(expandBtn)
    expect(screen.getByText(m.audit.change.skipUserPluginsOnce)).toBeInTheDocument()
  })

  it("marks the active start button aria-busy while applying skip and starting", async () => {
    const user = userEvent.setup()
    let releaseStart!: () => void
    const onStart = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseStart = resolve
        })
    )
    renderCard({ choiceRequired: true, onStart })
    const skipBtn = await screen.findByRole("button", { name: m.actions.skipUserPlugins })
    const clickPromise = user.click(skipBtn)
    await waitFor(() => expect(onStart).toHaveBeenCalledTimes(1))
    releaseStart()
    await clickPromise
    expect(skipBtn).toHaveAttribute("aria-busy", "false")
  })
})
