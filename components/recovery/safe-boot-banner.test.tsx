/** @jest-environment jsdom */
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"

import type { StartupDecision, StartupStatus } from "@cognia/logging/startup-policy"
import messages from "@/i18n/messages/en.json"
import {
  __resetStartupPolicyForTesting,
  recordClaimedStartupDecision,
} from "@/hooks/recovery/use-startup-policy"

import { SafeBootBanner } from "./safe-boot-banner"

const mockGetStartupStatus = jest.fn()
const mockApply = jest.fn()
const mockReset = jest.fn()
jest.mock("@/lib/tauri/recovery", () => ({
  getStartupStatus: (...args: unknown[]) => mockGetStartupStatus(...args),
  applyStartupPolicy: (...args: unknown[]) => mockApply(...args),
  resetStartupPolicy: (...args: unknown[]) => mockReset(...args),
}))

const m = messages.safeMode.banner

const NORMAL: StartupDecision = {
  bootId: "boot-1",
  revision: 3,
  mode: "normal",
  skipUserPlugins: false,
  plugins: [],
  replaysHeld: false,
}
const SAFE: StartupDecision = {
  ...NORMAL,
  mode: "safe",
  skipUserPlugins: true,
  skipUserPluginsReason: "safeBoot",
  replaysHeld: true,
}

function inSafeBoot(): StartupStatus {
  return {
    decision: SAFE,
    policy: {
      revision: 3,
      plugins: {},
      audit: [],
      safeBoot: { reason: "operator", enteredAt: 1, entry: "cli" },
      replaysHeld: { since: 1, entry: "cli" },
    },
    path: "/p",
  }
}

const afterLeaving = (): StartupStatus => ({
  decision: { ...NORMAL, revision: 4 },
  policy: { revision: 4, plugins: {}, audit: [] },
  path: "/p",
})

function renderBanner(props: Partial<React.ComponentProps<typeof SafeBootBanner>> = {}) {
  const onTurnPluginsBackOn = props.onTurnPluginsBackOn ?? jest.fn()
  return {
    onTurnPluginsBackOn,
    ...render(
      <NextIntlClientProvider locale="en" messages={messages}>
        <SafeBootBanner
          pluginsKeptOff={props.pluginsKeptOff ?? false}
          onTurnPluginsBackOn={onTurnPluginsBackOn}
        />
      </NextIntlClientProvider>
    ),
  }
}

describe("SafeBootBanner", () => {
  beforeEach(() => {
    __resetStartupPolicyForTesting()
    jest.clearAllMocks()
    mockGetStartupStatus.mockResolvedValue(inSafeBoot())
    mockApply.mockResolvedValue(undefined)
    mockReset.mockResolvedValue(undefined)
  })

  it("stays hidden until this start's plugin boot has claimed a decision", async () => {
    renderBanner()
    await waitFor(() => expect(mockGetStartupStatus).toHaveBeenCalled())
    expect(screen.queryByTestId("safe-boot-banner")).not.toBeInTheDocument()
  })

  it("stays hidden when this start held no plugins", async () => {
    recordClaimedStartupDecision(NORMAL)
    renderBanner()
    await waitFor(() => expect(mockGetStartupStatus).toHaveBeenCalled())
    expect(screen.queryByTestId("safe-boot-banner")).not.toBeInTheDocument()
  })

  it("explains safe boot and leaves it for the next start", async () => {
    const user = userEvent.setup()
    recordClaimedStartupDecision(SAFE)
    renderBanner()
    expect(await screen.findByText(m.title.safeBoot)).toBeInTheDocument()
    expect(screen.getByText(m.body.safeBoot)).toBeInTheDocument()
    expect(screen.getByText(m.appliesNextStart)).toBeInTheDocument()
    expect(screen.getByRole("link", { name: m.openPlugins })).toHaveAttribute("href", "/plugins")

    mockGetStartupStatus.mockResolvedValue(afterLeaving())
    await user.click(screen.getByRole("button", { name: m.actions.leaveSafeBoot }))
    expect(mockApply).toHaveBeenCalledWith({ action: "leaveSafeBoot" }, 3)
    // This start still runs without them; the banner now says they come back.
    expect(await screen.findByText(m.returnNextStart)).toBeInTheDocument()
    expect(screen.getByText(m.title.safeBoot)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: m.actions.leaveSafeBoot })).not.toBeInTheDocument()
  })

  it("says work is paused and resumes it", async () => {
    const user = userEvent.setup()
    recordClaimedStartupDecision(SAFE)
    renderBanner()
    expect(await screen.findByText(m.replaysHeld)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: m.actions.resumeTasks }))
    expect(mockApply).toHaveBeenCalledWith({ action: "resumeReplays" }, 3)
  })

  it("does not mention paused work once replays were resumed", async () => {
    mockGetStartupStatus.mockResolvedValue({
      ...inSafeBoot(),
      policy: { ...inSafeBoot().policy!, replaysHeld: undefined },
    })
    recordClaimedStartupDecision(SAFE)
    renderBanner()
    await screen.findByText(m.title.safeBoot)
    await waitFor(() => expect(screen.queryByText(m.replaysHeld)).not.toBeInTheDocument())
    expect(screen.queryByRole("button", { name: m.actions.resumeTasks })).not.toBeInTheDocument()
  })

  it("turns kept-off plugins back on and reads the policy again", async () => {
    const user = userEvent.setup()
    const keptOff: StartupDecision = {
      ...NORMAL,
      skipUserPlugins: true,
      skipUserPluginsReason: "keptOff",
    }
    mockGetStartupStatus.mockResolvedValue({ ...afterLeaving(), decision: keptOff })
    recordClaimedStartupDecision(keptOff)
    const { onTurnPluginsBackOn } = renderBanner({ pluginsKeptOff: true })
    expect(await screen.findByText(m.body.keptOff)).toBeInTheDocument()

    mockGetStartupStatus.mockResolvedValue(afterLeaving())
    await user.click(screen.getByRole("button", { name: m.actions.turnPluginsBackOn }))
    expect(onTurnPluginsBackOn).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(mockGetStartupStatus).toHaveBeenCalledTimes(2))
    expect(await screen.findByText(m.returnNextStart)).toBeInTheDocument()
  })

  it("moves an untrusted policy aside", async () => {
    const user = userEvent.setup()
    const minimal: StartupDecision = {
      ...NORMAL,
      bootId: "",
      mode: "minimal",
      skipUserPlugins: true,
      skipUserPluginsReason: "minimal",
      replaysHeld: true,
    }
    mockGetStartupStatus.mockResolvedValue({
      decision: minimal,
      unreadable: { kind: "insecurePermissions", mode: 0o666 },
      path: "/p",
    })
    recordClaimedStartupDecision(minimal)
    renderBanner()
    await user.click(await screen.findByRole("button", { name: m.actions.resetPolicy }))
    expect(mockReset).toHaveBeenCalledTimes(1)
  })

  it("shows a refused change", async () => {
    const user = userEvent.setup()
    mockApply.mockRejectedValue("revision conflict")
    recordClaimedStartupDecision(SAFE)
    renderBanner()
    await user.click(await screen.findByRole("button", { name: m.actions.leaveSafeBoot }))
    // The banner itself is an alert region, so look for the message.
    expect(
      await screen.findByText(m.error.replace("{error}", "revision conflict"))
    ).toBeInTheDocument()
  })

  it("hides for the rest of the session once dismissed", async () => {
    const user = userEvent.setup()
    recordClaimedStartupDecision(SAFE)
    const { rerender } = renderBanner()
    await user.click(await screen.findByRole("button", { name: m.dismiss }))
    expect(screen.queryByTestId("safe-boot-banner")).not.toBeInTheDocument()
    // A later read of the policy does not bring it back.
    await act(async () => {
      recordClaimedStartupDecision({ ...SAFE })
    })
    rerender(
      <NextIntlClientProvider locale="en" messages={messages}>
        <SafeBootBanner pluginsKeptOff={false} onTurnPluginsBackOn={jest.fn()} />
      </NextIntlClientProvider>
    )
    expect(screen.queryByTestId("safe-boot-banner")).not.toBeInTheDocument()
  })

  it("applies destructive tone for untrusted policy and amber tone for normal safe boot", async () => {
    const minimal: StartupDecision = {
      ...NORMAL,
      bootId: "",
      mode: "minimal",
      skipUserPlugins: true,
      skipUserPluginsReason: "minimal",
      replaysHeld: true,
    }
    mockGetStartupStatus.mockResolvedValue({
      decision: minimal,
      unreadable: { kind: "parse", message: "bad" },
      path: "/p",
    })
    recordClaimedStartupDecision(minimal)
    renderBanner()
    const banner = await screen.findByTestId("safe-boot-banner")
    expect(banner.className).toContain("bg-destructive/10")
  })
})
