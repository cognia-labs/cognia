/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"

import { bumpAccountEpoch } from "@/lib/accounts/switch-barrier"
import type { CompanionHostRecord } from "@/lib/companion/credential-book"
import { useAccountStore } from "@/stores/account/account-store"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { mobileHostEntries, MobilePairedServersSheet } from "./mobile-paired-servers-sheet"

const push = jest.fn()
const replace = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push, replace }) }))
jest.mock("next-intl", () => ({
  useTranslations: (namespace?: string) => (key: string, vars?: Record<string, unknown>) => {
    // The shared biometric reason labels resolve against the real bundle, so
    // the blocked message is asserted with the words a person actually reads.
    if (namespace === "common.biometricBlocked") {
      const en = jest.requireActual("@/i18n/messages/en.json") as {
        common: { biometricBlocked: Record<string, string> }
      }
      return en.common.biometricBlocked[key] ?? key
    }
    if (key === "removeTitle") return `Remove ${vars?.name ?? ""}`
    if (key === "biometricFailed") return `The Host was not removed. ${vars?.reason ?? ""}`
    return key
  },
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn() } }))
jest.mock("@/lib/capacitor/haptics", () => ({ impact: jest.fn() }))
jest.mock("@/hooks/ui/use-back-dismiss", () => ({ useBackDismiss: jest.fn() }))
// `null` passes the prompt; a reason makes the guard refuse with that code.
const guardBlock: { reason: string | null; calls: number; pause?: Promise<void> } = {
  reason: null,
  calls: 0,
}
let mockDeletePairingRequired = true
let mockStandalone = false
jest.mock("@/stores/account/account-store", () => {
  const { create } = jest.requireActual("zustand")
  return { useAccountStore: create(() => ({})) }
})
jest.mock("@/stores/settings", () => {
  const getState = () => ({
    settings: {
      mobileRuntimeMode: mockStandalone ? "standalone" : "paired",
      biometricRequiredFor: { deletePairing: mockDeletePairingRequired },
    },
  })
  return {
    useSettingsStore: Object.assign((select: (state: unknown) => unknown) => select(getState()), {
      getState,
    }),
  }
})
jest.mock("@/hooks/use-biometric-guard", () => ({
  useBiometricGuard: () => async (_request: unknown, action: () => Promise<void>) => {
    guardBlock.calls += 1
    if (guardBlock.pause) await guardBlock.pause
    if (guardBlock.reason) return { kind: "blocked", reason: guardBlock.reason }
    await action()
    return { kind: "ran" }
  },
}))
jest.mock("@/lib/accounts/active-account-id", () => ({ DEFAULT_LOCAL_ACCOUNT_ID: "local_acct_a" }))

const switchHost = jest.fn().mockResolvedValue(undefined)
const removeHost = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/companion/host-orchestration", () => ({
  switchCompanionHost: (...args: unknown[]) => switchHost(...args),
}))
jest.mock("@/lib/companion/host-removal", () => ({
  removeCompanionHost: (...args: unknown[]) => removeHost(...args),
}))

let records: CompanionHostRecord[] = []
let active: CompanionHostRecord | null = null
const listHosts = jest.fn(async (_accountId: string) => records)
const getActive = jest.fn(async (_accountId: string) => active)
jest.mock("@/lib/companion/credential-book", () => ({
  activeAccountNamespace: () => null,
  companionCredentialBook: () => ({
    list: listHosts,
    getActive,
  }),
}))

function host(hostId: string, label = hostId): CompanionHostRecord {
  return {
    hostId,
    accountNamespace: "local_acct_a",
    label,
    endpoints: { baseUrl: `https://${hostId}.local:7890` },
    tlsPin: `pin-${hostId}`,
    cursorNamespace: `local_acct_a:${hostId}`,
    deviceId: `device-${hostId}`,
    deviceKeyThumbprint: `thumb-${hostId}`,
    serverVersion: "1.0.0",
    connection: { status: "online", generation: 0, lastOkAt: 100, lastErrorAt: null, lastError: null },
    createdAt: 1,
    updatedAt: 1,
  }
}

beforeEach(() => {
  clearActiveRuntimeTargetContext()
  useAccountStore.setState({
    accounts: [],
    activeAccountId: null,
    unlockedAccountId: null,
    accountRevision: 1,
    loaded: true,
  })
  listHosts.mockClear()
  getActive.mockClear()
  jest.mocked(toast.success).mockClear()
  mockStandalone = false
  mockDeletePairingRequired = true
  records = []
  active = null
  guardBlock.reason = null
  guardBlock.calls = 0
  guardBlock.pause = undefined
  push.mockClear()
  replace.mockClear()
  switchHost.mockClear()
  removeHost.mockClear()
})

function selectProfile(id: string, unlocked = true) {
  const profile = useAccountStore.getState()
  useAccountStore.setState({
    activeAccountId: id,
    unlockedAccountId: unlocked ? id : null,
    accountRevision: profile.accountRevision + 1,
  })
}

it("lists, switches and removes Hosts for the unlocked mobile profile", async () => {
  selectProfile("acct_second")
  records = [host("host-a", "A"), host("host-b", "B")].map((row) => ({
    ...row,
    accountNamespace: "acct_second",
  }))
  active = records[0]
  render(<MobilePairedServersSheet open onOpenChange={jest.fn()} />)
  fireEvent.click(await screen.findByRole("button", { name: /^B / }))
  await waitFor(() => expect(switchHost).toHaveBeenCalledTimes(1))
  expect(listHosts).toHaveBeenCalledWith("acct_second")
  expect(getActive).toHaveBeenCalledWith("acct_second")
  expect(switchHost).toHaveBeenCalledWith({
    accountId: "acct_second",
    hostId: "host-b",
    platform: "mobile",
  })
  fireEvent.click(screen.getByTestId("mobile-paired-remove-host-a"))
  fireEvent.click(screen.getByRole("button", { name: "confirmRemove" }))
  await waitFor(() =>
    expect(removeHost).toHaveBeenCalledWith({
      localAccountId: "acct_second",
      hostId: "host-a",
      fallbackHostId: "host-b",
      platform: "mobile",
    })
  )
})

it.each(["locked", "standalone", "switching"])(
  "cannot consult or act on a pairing while the profile is %s",
  async (mode) => {
    selectProfile("acct_second", mode !== "locked")
    if (mode === "switching") setActiveRuntimeTargetContext("acct_first", "host-a")
    mockStandalone = mode === "standalone"
    records = [host("host-a", "First")]
    render(<MobilePairedServersSheet open onOpenChange={jest.fn()} />)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(listHosts).not.toHaveBeenCalled()
    expect(getActive).not.toHaveBeenCalled()
    expect(screen.queryByText("First")).not.toBeInTheDocument()
  }
)

it("drops a delayed list from a prior profile and clears the old removal choice", async () => {
  selectProfile("acct_first")
  const pending = Promise.withResolvers<CompanionHostRecord[]>()
  listHosts.mockReturnValueOnce(pending.promise)
  render(<MobilePairedServersSheet open onOpenChange={jest.fn()} />)
  await waitFor(() => expect(listHosts).toHaveBeenCalled())
  records = [host("host-b", "Second")]
  act(() => selectProfile("acct_second"))
  await act(async () => {
    pending.resolve([host("host-a", "First")])
  })
  expect(await screen.findByText("Second")).toBeInTheDocument()
  expect(screen.queryByText("First")).not.toBeInTheDocument()
  fireEvent.click(screen.getByTestId("mobile-paired-remove-host-b"))
  expect(screen.getByText("Remove Second")).toBeInTheDocument()
  act(() => selectProfile("acct_second", false))
  expect(screen.queryByText("Remove Second")).not.toBeInTheDocument()
})

it.each(["switch", "reopen", "dismiss", "lock-start"])(
  "abandons confirmation after %s while biometrics are pending",
  async (change) => {
    selectProfile("acct_first")
    const pause = Promise.withResolvers<void>()
    guardBlock.pause = pause.promise
    records = [host("host-a", "First")]
    active = records[0]
    const view = render(<MobilePairedServersSheet open onOpenChange={jest.fn()} />)
    fireEvent.click(await screen.findByTestId("mobile-paired-remove-host-a"))
    fireEvent.click(screen.getByRole("button", { name: "confirmRemove" }))
    expect(guardBlock.calls).toBe(1)
    if (change === "dismiss")
      view.rerender(<MobilePairedServersSheet open={false} onOpenChange={jest.fn()} />)
    else if (change === "lock-start") bumpAccountEpoch()
    else
      act(() => {
        selectProfile("acct_second")
        if (change === "reopen") selectProfile("acct_first")
      })
    await act(async () => {
      pause.resolve()
    })
    expect(removeHost).not.toHaveBeenCalled()
    expect(replace).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  }
)

it("leaves the new profile on its own screen when a prior removal completes", async () => {
  selectProfile("acct_first")
  const pending = Promise.withResolvers<void>()
  removeHost.mockReturnValueOnce(pending.promise)
  records = [host("host-a", "First")]
  active = records[0]
  render(<MobilePairedServersSheet open onOpenChange={jest.fn()} />)
  fireEvent.click(await screen.findByTestId("mobile-paired-remove-host-a"))
  fireEvent.click(screen.getByRole("button", { name: "confirmRemove" }))
  await waitFor(() => expect(removeHost).toHaveBeenCalledTimes(1))
  records = [host("host-b", "Second")]
  active = records[0]
  act(() => selectProfile("acct_second"))
  await act(async () => {
    pending.resolve()
  })
  expect(replace).not.toHaveBeenCalled()
  expect(toast.success).not.toHaveBeenCalled()
  expect(await screen.findByText("Second")).toBeInTheDocument()
})

it("does not close a new profile's sheet after an old switch finishes", async () => {
  selectProfile("acct_first")
  const pending = Promise.withResolvers<void>()
  switchHost.mockReturnValueOnce(pending.promise)
  records = [host("host-a", "First")]
  const close = jest.fn()
  render(<MobilePairedServersSheet open onOpenChange={close} />)
  fireEvent.click(await screen.findByRole("button", { name: /^First / }))
  expect(switchHost).toHaveBeenCalledTimes(1)
  records = [host("host-b", "Second")]
  act(() => selectProfile("acct_second"))
  await act(async () => {
    pending.resolve()
  })
  expect(close).not.toHaveBeenCalled()
  expect(toast.success).not.toHaveBeenCalled()
  expect(await screen.findByText("Second")).toBeInTheDocument()
})

it("builds the canonical list from Credential Book records with the active Host first", () => {
  expect(mobileHostEntries([host("host-b", "B"), host("host-a", "A")], "host-b")).toEqual([
    expect.objectContaining({ hostId: "host-b", active: true }),
    expect.objectContaining({ hostId: "host-a", active: false }),
  ])
})

it("adds and directly switches stable Host ids through production actions", async () => {
  records = [host("host-a", "A"), host("host-b", "B")]
  active = records[0]
  render(<MobilePairedServersSheet open onOpenChange={jest.fn()} />)
  await screen.findByTestId("mobile-paired-row-host-b")

  fireEvent.click(screen.getByText("addHost"))
  expect(push).toHaveBeenCalledWith("/pair?mode=add")
  fireEvent.click(screen.getByTestId("mobile-paired-row-host-b"))
  await waitFor(() => expect(switchHost).toHaveBeenCalledWith({ accountId: "local_acct_a", hostId: "host-b", platform: "mobile" }))
})

it("requires destructive confirmation and passes the selected fallback", async () => {
  records = [host("host-a", "A"), host("host-b", "B")]
  active = records[0]
  render(<MobilePairedServersSheet open onOpenChange={jest.fn()} />)
  await screen.findByTestId("mobile-paired-remove-host-a")

  fireEvent.click(screen.getByTestId("mobile-paired-remove-host-a"))
  expect(screen.getByText("Remove A")).toBeInTheDocument()
  fireEvent.click(screen.getByText("confirmRemove"))
  await waitFor(() => expect(removeHost).toHaveBeenCalledWith({
    localAccountId: "local_acct_a",
    hostId: "host-a",
    fallbackHostId: "host-b",
    platform: "mobile",
  }))
})

it("shows localized failure state without dropping the Host", async () => {
  records = [host("host-a", "A"), host("host-b", "B")]
  active = records[0]
  switchHost.mockRejectedValueOnce(new Error("offline failure"))
  render(<MobilePairedServersSheet open onOpenChange={jest.fn()} />)
  await screen.findByTestId("mobile-paired-row-host-b")
  fireEvent.click(screen.getByTestId("mobile-paired-row-host-b"))
  expect(await screen.findByRole("alert")).toHaveTextContent("offline failure")
  expect(screen.getByTestId("mobile-paired-row-host-a")).toBeInTheDocument()
})

it("enters the unpaired flow after the sole Host is removed", async () => {
  records = [host("host-a", "A")]
  active = records[0]
  render(<MobilePairedServersSheet open onOpenChange={jest.fn()} />)
  await screen.findByTestId("mobile-paired-remove-host-a")

  fireEvent.click(screen.getByTestId("mobile-paired-remove-host-a"))
  fireEvent.click(screen.getByText("confirmRemove"))

  await waitFor(() => expect(replace).toHaveBeenCalledWith("/pair"))
})

it("explains a blocked biometric prompt in words and keeps the Host", async () => {
  guardBlock.reason = "unavailable"
  records = [host("host-a", "A"), host("host-b", "B")]
  active = records[0]
  render(<MobilePairedServersSheet open onOpenChange={jest.fn()} />)
  await screen.findByTestId("mobile-paired-remove-host-a")

  fireEvent.click(screen.getByTestId("mobile-paired-remove-host-a"))
  fireEvent.click(screen.getByText("confirmRemove"))

  const message = await screen.findByText(
    "The Host was not removed. Biometric check isn't available on this device."
  )
  expect(message.textContent).not.toMatch(/\bunavailable\b/)
  expect(removeHost).not.toHaveBeenCalled()
  expect(screen.getByTestId("mobile-paired-row-host-a")).toBeInTheDocument()
})

it("says nothing when the person cancels the biometric prompt", async () => {
  guardBlock.reason = "cancelled"
  records = [host("host-a", "A"), host("host-b", "B")]
  active = records[0]
  render(<MobilePairedServersSheet open onOpenChange={jest.fn()} />)
  await screen.findByTestId("mobile-paired-remove-host-a")

  fireEvent.click(screen.getByTestId("mobile-paired-remove-host-a"))
  fireEvent.click(screen.getByText("confirmRemove"))

  await waitFor(() => expect(guardBlock.calls).toBe(1))
  await waitFor(() => expect(screen.getByTestId("mobile-paired-row-host-b")).toBeEnabled())
  expect(screen.queryByText(/The Host was not removed/)).not.toBeInTheDocument()
  expect(removeHost).not.toHaveBeenCalled()
})

it("respects a disabled deletePairing policy after destructive confirmation", async () => {
  mockDeletePairingRequired = false
  guardBlock.reason = "cancelled"
  records = [host("host-a", "A"), host("host-b", "B")]
  active = records[0]
  render(<MobilePairedServersSheet open onOpenChange={jest.fn()} />)
  await screen.findByTestId("mobile-paired-remove-host-a")
  fireEvent.click(screen.getByTestId("mobile-paired-remove-host-a"))
  expect(removeHost).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText("confirmRemove"))
  await waitFor(() => expect(removeHost).toHaveBeenCalledTimes(1))
  expect(guardBlock.calls).toBe(0)
})
