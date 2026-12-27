/** @jest-environment jsdom */

import { act, renderHook } from "@testing-library/react"

import type { BotCatalogEntry } from "@/lib/bot/console/catalog"
import type { BotCredentialCandidate } from "@/lib/bot/console/credential-candidates"

const controlBotAutomation = jest.fn(async (..._args: unknown[]) => ({}))
const setBotInputSlot = jest.fn(async (..._args: unknown[]) => ({}))
const installBotFromCatalog = jest.fn(async (_input: unknown) => ({ id: "boti_new" }))
const updateBotConfig = jest.fn(
  async (_id: string, _config: Record<string, unknown>, _grant?: unknown) => ({})
)
const bindBotCredential = jest.fn(
  async (_id: string, _slot: string, _binding: unknown, _options?: unknown) => ({})
)
const setBotInstallationEnabled = jest.fn(async (_id: string, _enabled: boolean) => ({
  status: "enabled",
}))
const uninstallBotInstallation = jest.fn(async (_id: string) => undefined)
const setBotExecutionRoute = jest.fn(async (_id: string, _route: unknown) => ({}))
const setBotOutboundRecipients = jest.fn(async (_id: string, _recipients: unknown) => ({}))

let availability = { state: "available", reason: "local-host" }

// Declared INSIDE the factory: `jest.mock` is hoisted above every `const` in
// this file, so referring to one declared out here is a temporal-dead-zone
// error at import time rather than a failing assertion.
jest.mock("@/lib/bot/control-writes", () => {
  class BotLifecycleUnavailableError extends Error {
    readonly availability = { state: "unsupported", reason: "requires-companion" }
  }
  class BotNotInstallableError extends Error {}
  class BotCredentialBindingError extends Error {
    readonly reason = "wrongAccount"
  }
  class BotDefinitionMissingError extends Error {}
  class BotWorkAffectedError extends Error {
    constructor(readonly work: unknown) {
      super("affected")
    }
  }
  class BotControlTargetMissingError extends Error {
    readonly what = "installation"
  }
  return {
    BotLifecycleUnavailableError,
    BotCredentialBindingError,
    controlBotAutomation: (...args: unknown[]) => controlBotAutomation(...args),
    setBotInputSlot: (...args: unknown[]) => setBotInputSlot(...args),
    resolveBotAutomationAvailability: () => availability,
    BotNotInstallableError,
    BotDefinitionMissingError,
    BotWorkAffectedError,
    BotControlTargetMissingError,
    installBotFromCatalog: (input: unknown) => installBotFromCatalog(input),
    updateBotConfig: (id: string, config: Record<string, unknown>, grant?: unknown) =>
      grant ? updateBotConfig(id, config, grant) : updateBotConfig(id, config),
    bindBotCredential: (id: string, slot: string, binding: unknown, options: unknown) =>
      bindBotCredential(id, slot, binding, options),
    setBotInstallationEnabled: (id: string, enabled: boolean) =>
      setBotInstallationEnabled(id, enabled),
    uninstallBotInstallation: (id: string) => uninstallBotInstallation(id),
    setBotExecutionRoute: (id: string, route: unknown) => setBotExecutionRoute(id, route),
    setBotOutboundRecipients: (id: string, recipients: unknown) =>
      setBotOutboundRecipients(id, recipients),
    resolveBotLifecycleWriteAvailability: () => availability,
  }
})

let notifyRoute: (() => void) | undefined
jest.mock("@/lib/runtime/runtime-snapshot-store", () => ({
  subscribeRuntimeSnapshot: (listener: () => void) => {
    notifyRoute = listener
    return () => {
      notifyRoute = undefined
    }
  },
}))
jest.mock("@/lib/tauri/transport-routing", () => ({
  subscribeActiveRemoteTransport: () => () => {},
}))
jest.mock("@/stores/remote-host/remote-host-store", () => ({
  useRemoteHostStore: { subscribe: () => () => {} },
}))

const success = jest.fn()
const error = jest.fn()
const info = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...a: unknown[]) => success(...a),
    error: (...a: unknown[]) => error(...a),
    info: (...a: unknown[]) => info(...a),
  },
}))

import { useBotLifecycleActions, useBotLifecycleReadiness } from "./use-bot-lifecycle-actions"

const {
  BotLifecycleUnavailableError: FakeUnavailable,
  BotNotInstallableError: FakeNotInstallable,
  BotDefinitionMissingError: FakeDefinitionMissing,
} = jest.requireMock("@/lib/bot/control-writes") as {
  BotLifecycleUnavailableError: new (message: string) => Error
  BotNotInstallableError: new (message: string) => Error
  BotDefinitionMissingError: new (message: string) => Error
}

function entry(): BotCatalogEntry {
  return {
    definitionId: "acme:digest",
    source: "plugin",
    name: "Daily digest",
    version: "1.0.0",
    executor: "workflow",
    triggers: [],
    slots: [],
    requiredSlots: [],
    installedCount: 0,
    unresolvedHandler: false,
  }
}

const CANDIDATE: BotCredentialCandidate = {
  value: "iacc_1",
  kind: "integration-account",
  label: "Octocat",
  disabled: false,
}

beforeEach(() => {
  installBotFromCatalog.mockClear().mockResolvedValue({ id: "boti_new" })
  updateBotConfig.mockClear().mockResolvedValue({})
  bindBotCredential.mockClear().mockResolvedValue({})
  setBotInstallationEnabled.mockClear().mockResolvedValue({ status: "enabled" })
  uninstallBotInstallation.mockClear().mockResolvedValue(undefined)
  success.mockClear()
  error.mockClear()
  info.mockClear()
  availability = { state: "available", reason: "local-host" }
})

describe("useBotLifecycleReadiness", () => {
  it("reports whether the lifecycle may be driven from here", () => {
    const { result } = renderHook(() => useBotLifecycleReadiness())
    expect(result.current).toEqual({ availability, can: true, canAutomation: true })
  })

  it("re-reads when the runtime changes under it", () => {
    // A control that asked once at mount keeps offering itself after the
    // desktop it was reading pairs with a remote host.
    const { result } = renderHook(() => useBotLifecycleReadiness())
    expect(result.current.can).toBe(true)

    availability = { state: "unsupported", reason: "operation-unavailable" }
    act(() => notifyRoute?.())
    expect(result.current.can).toBe(false)
  })
})

describe("useBotLifecycleActions", () => {
  it("returns the new installation id so the console can select it", async () => {
    const { result } = renderHook(() => useBotLifecycleActions())
    let id: string | undefined
    await act(async () => {
      id = await result.current.install({ entry: entry(), scope: { kind: "account" } })
    })
    expect(id).toBe("boti_new")
    expect(success).toHaveBeenCalledWith("Daily digest installed")
  })

  it("answers undefined rather than a fake id when the install refuses", async () => {
    installBotFromCatalog.mockRejectedValue(new FakeNotInstallable("no handler"))
    const { result } = renderHook(() => useBotLifecycleActions())
    let id: string | undefined = "unset"
    await act(async () => {
      id = await result.current.install({ entry: entry(), scope: { kind: "account" } })
    })
    expect(id).toBeUndefined()
    expect(error).toHaveBeenCalledWith("That Bot cannot be installed while its handler is missing.")
  })

  it("reports the status the write RESULTED in, not the one that was asked for", async () => {
    // Asking to enable a Bot with an unbound slot or an empty required setting
    // answers `needs_setup`, and saying "enabled" there would contradict the
    // row the user is looking at.
    setBotInstallationEnabled.mockResolvedValue({ status: "needs_setup" })
    const { result } = renderHook(() => useBotLifecycleActions())
    await act(() => result.current.setEnabled("boti_1", true))
    expect(success).toHaveBeenCalledWith(
      "Still needs a credential or a required setting, so it stays off"
    )
  })

  it("turns a picked candidate into exactly one id, and a clear into null", async () => {
    const { result } = renderHook(() => useBotLifecycleActions())
    await act(() => result.current.bindCredential("boti_1", "gh", CANDIDATE))
    expect(bindBotCredential).toHaveBeenCalledWith(
      "boti_1",
      "gh",
      { integrationAccountId: "iacc_1" },
      {}
    )

    await act(() => result.current.bindCredential("boti_1", "gh", null))
    expect(bindBotCredential).toHaveBeenLastCalledWith("boti_1", "gh", null, {})
  })

  it("explains an unavailable write with its reason, not a generic failure", async () => {
    updateBotConfig.mockRejectedValue(new FakeUnavailable("nope"))
    const { result } = renderHook(() => useBotLifecycleActions())
    await act(() => result.current.saveConfig("boti_1", {}))
    expect(error).toHaveBeenCalledWith("That change cannot be made from here", {
      description: "This browser cannot run Bots. Pair a Host or use the desktop app.",
    })
  })

  it("saves a model route through its own write and reports it", async () => {
    setBotExecutionRoute.mockClear()
    const { result } = renderHook(() => useBotLifecycleActions())
    let saved = false
    await act(async () => {
      saved = await result.current.saveRoute("boti_1", { mode: "native" })
    })
    expect(saved).toBe(true)
    expect(setBotExecutionRoute).toHaveBeenCalledWith("boti_1", { mode: "native" })
    setBotExecutionRoute.mockRejectedValueOnce(new Error("refused"))
    await act(async () => {
      saved = await result.current.saveRoute("boti_1", null)
    })
    expect(saved).toBe(false)
  })

  it("saves the recipient list and reports a refusal (ADR-0239)", async () => {
    const { result } = renderHook(() => useBotLifecycleActions())
    const recipients = [
      {
        recipient: { kind: "mail" as const, channel: "mail", recipient: "mail:ops@example.com" },
        addedAt: 1,
        addedBy: "local-user" as const,
      },
    ]
    let saved = false
    await act(async () => {
      saved = await result.current.saveOutboundRecipients("boti_1", recipients)
    })
    expect(saved).toBe(true)
    expect(setBotOutboundRecipients).toHaveBeenCalledWith("boti_1", recipients)
    expect(success).toHaveBeenLastCalledWith("Recipient list saved")
    setBotOutboundRecipients.mockRejectedValueOnce(new Error("refused"))
    await act(async () => {
      saved = await result.current.saveOutboundRecipients("boti_1", [])
    })
    expect(saved).toBe(false)
  })

  it("passes an explicit authority grant with the same configuration save", async () => {
    const { result } = renderHook(() => useBotLifecycleActions())
    const grant = {
      maxAuthority: "bypassPermissions",
      maxAutonomy: "autopilot",
      requireApprovalForWrites: false,
    } as const
    await act(() => result.current.saveConfig("boti_1", { repository: "owner/repo" }, grant))
    expect(updateBotConfig).toHaveBeenCalledWith("boti_1", { repository: "owner/repo" }, grant)
  })

  it("names a missing definition, which needs a different remedy from a missing row", async () => {
    bindBotCredential.mockRejectedValue(new FakeDefinitionMissing("gone"))
    const { result } = renderHook(() => useBotLifecycleActions())
    await act(() => result.current.bindCredential("boti_1", "gh", CANDIDATE))
    expect(error).toHaveBeenCalledWith(
      "That Bot's definition is gone. Reinstall the plugin that owned it, or uninstall this Bot."
    )
  })

  it("says the host is waiting for approval, with the code, rather than failing", async () => {
    const { HostConsentRequiredError } = jest.requireActual("@/lib/tauri/admin-lease")
    uninstallBotInstallation.mockRejectedValue(
      new HostConsentRequiredError("REMOTE_CONSENT_REQUIRED (code K7Q2)", "K7Q2")
    )
    const { result } = renderHook(() => useBotLifecycleActions())
    await act(async () => {
      await result.current.uninstall("boti_1")
    })
    expect(info).toHaveBeenCalledWith(expect.stringContaining("K7Q2"))
    expect(error).not.toHaveBeenCalled()
  })

  it("keeps the underlying message for anything unexpected", async () => {
    uninstallBotInstallation.mockRejectedValue(new Error("QuotaExceededError"))
    const { result } = renderHook(() => useBotLifecycleActions())
    let removed: boolean | undefined
    await act(async () => {
      removed = await result.current.uninstall("boti_1")
    })
    expect(removed).toBe(false)
    expect(error).toHaveBeenCalledWith("The change could not be saved", {
      description: "QuotaExceededError",
    })
  })

  it("clears the pending key even when the write throws", async () => {
    updateBotConfig.mockRejectedValue(new Error("boom"))
    const { result } = renderHook(() => useBotLifecycleActions())
    await act(() => result.current.saveConfig("boti_1", {}))
    expect(result.current.pending.has("config:boti_1")).toBe(false)
  })
})

it("routes pause/cancel and trigger input choices through their human control writes", async () => {
  controlBotAutomation.mockClear()
  setBotInputSlot.mockClear()
  const { result } = renderHook(() => useBotLifecycleActions())
  await act(async () => {
    await result.current.controlAutomation("bot", "pause")
  })
  expect(controlBotAutomation).toHaveBeenCalledWith("bot", "pause", undefined)
  await act(async () => {
    await result.current.controlAutomation("bot", "cancel", "delivery")
  })
  expect(controlBotAutomation).toHaveBeenCalledWith("bot", "cancel", "delivery")
  await act(async () => {
    await result.current.setInputSlot("bot", "input", "account-two")
  })
  expect(setBotInputSlot).toHaveBeenCalledWith("bot", "input", "account-two", {})
  expect(result.current.pending.size).toBe(0)
})

describe("a change that would drop accepted work", () => {
  const work = { queued: 2, running: 1, waiting: 0 }
  const { BotWorkAffectedError } = jest.requireMock("@/lib/bot/control-writes") as {
    BotWorkAffectedError: new (work: unknown) => Error
  }

  beforeEach(() => {
    setBotInputSlot.mockReset().mockResolvedValue({})
    bindBotCredential.mockReset().mockResolvedValue({})
    success.mockClear()
    error.mockClear()
  })

  it("is put to the person, and sent again with their answer", async () => {
    setBotInputSlot.mockRejectedValueOnce(new BotWorkAffectedError(work))
    const { result } = renderHook(() => useBotLifecycleActions())
    await act(() => result.current.setInputSlot("bot", "input", "two"))

    expect(result.current.affecting?.work).toEqual(work)
    expect(success).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()

    await act(() => result.current.affecting!.confirm())
    expect(setBotInputSlot).toHaveBeenLastCalledWith("bot", "input", "two", {
      cancelAffectedWork: true,
    })
    expect(result.current.affecting).toBeNull()
    expect(success).toHaveBeenCalledWith("Input slot saved")
  })

  it("is dropped when they decline, and nothing more is sent", async () => {
    bindBotCredential.mockRejectedValueOnce(new BotWorkAffectedError(work))
    const { result } = renderHook(() => useBotLifecycleActions())
    await act(() => result.current.bindCredential("bot", "repo", null))
    act(() => result.current.affecting!.dismiss())

    expect(result.current.affecting).toBeNull()
    expect(bindBotCredential).toHaveBeenCalledTimes(1)
    expect(success).not.toHaveBeenCalled()
  })

  it("stays open when the confirmed change fails, with the reason", async () => {
    setBotInputSlot
      .mockRejectedValueOnce(new BotWorkAffectedError(work))
      .mockRejectedValueOnce(new Error("offline"))
    const { result } = renderHook(() => useBotLifecycleActions())
    await act(() => result.current.setInputSlot("bot", "input", "two"))
    await act(() => result.current.affecting!.confirm())

    expect(result.current.affecting?.work).toEqual(work)
    expect(error).toHaveBeenCalled()
    expect(success).not.toHaveBeenCalled()
  })
})
