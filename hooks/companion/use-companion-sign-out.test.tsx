/**
 * @jest-environment jsdom
 */
import { act, renderHook, waitFor } from "@testing-library/react"

import { DEFAULT_BIOMETRIC_GUARD } from "@cognia/agent-config-types"

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const routerMock = {
  replace: jest.fn(),
}
jest.mock("next/navigation", () => ({
  useRouter: () => routerMock,
}))

import type { VerifyOutcome } from "@/lib/capacitor/biometric"

const verifyMock = jest.fn(async (_opts: unknown): Promise<VerifyOutcome> => ({ kind: "verified" }))
jest.mock("@/lib/capacitor/biometric", () => ({
  verify: (opts: unknown) => verifyMock(opts),
}))

// The hook settles the pairing from the credential book before the prompt and
// removes exactly that pairing through `removeCompanionHost` (remote revoke
// first, then local erase) — mock both seams.
const removeMock: jest.Mock<Promise<void>, [unknown]> = jest.fn(
  async (_input: unknown) => undefined
)
jest.mock("@/lib/companion/host-removal", () => ({
  removeCompanionHost: (input: unknown) => removeMock(input),
}))

const hostA = { hostId: "host-a", label: "Studio" }
const hostB = { hostId: "host-b", label: "Laptop" }
const bookRef: { active: typeof hostA | null; hosts: (typeof hostA)[] } = {
  active: hostA,
  hosts: [hostA],
}
jest.mock("@/lib/companion/credential-book", () => ({
  companionCredentialBook: () => ({
    getActive: async () => bookRef.active,
    list: async () => bookRef.hosts,
  }),
}))

jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => "mobile" }))

const anthropicSignOutMock: jest.Mock<Promise<void>, []> = jest.fn(async () => undefined)
jest.mock("@/lib/subscription/anthropic/hooks", () => ({
  useActiveAnthropicCredential: () => ({
    activeAccountId: null,
    credential: null,
    loading: false,
    reload: jest.fn(async () => undefined),
    refresh: jest.fn(async () => null),
    signOut: anthropicSignOutMock,
  }),
}))

const settingsRef: {
  current: { biometricRequiredFor?: typeof DEFAULT_BIOMETRIC_GUARD } | undefined
} = { current: { biometricRequiredFor: { ...DEFAULT_BIOMETRIC_GUARD } } }

jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (s: { settings: typeof settingsRef.current }) => unknown) =>
    selector({ settings: settingsRef.current }),
}))

import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import { useCompanionSignOut } from "./use-companion-sign-out"

beforeEach(() => {
  routerMock.replace.mockClear()
  verifyMock.mockClear()
  verifyMock.mockResolvedValue({ kind: "verified" })
  removeMock.mockReset()
  removeMock.mockResolvedValue(undefined)
  anthropicSignOutMock.mockClear()
  bookRef.active = hostA
  bookRef.hosts = [hostA]
  setActiveRuntimeTargetContext("acct_a", "host-a")
  settingsRef.current = { biometricRequiredFor: { ...DEFAULT_BIOMETRIC_GUARD } }
})

afterEach(() => clearActiveRuntimeTargetContext())

const PROMPT = { reason: "Confirm to sign out", title: "Sign out" }

describe("useCompanionSignOut", () => {
  it("verifies biometric, clears anthropic + pairing, and redirects on success", async () => {
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))

    let outcome: Awaited<ReturnType<typeof result.current.signOut>> | null = null
    await act(async () => {
      outcome = await result.current.signOut()
    })

    expect(outcome).toEqual({ kind: "ok" })
    expect(verifyMock).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "Confirm to sign out" })
    )
    expect(anthropicSignOutMock).toHaveBeenCalledTimes(1)
    expect(removeMock).toHaveBeenCalledWith({
      accountId: "acct_a",
      hostId: "host-a",
      platform: "mobile",
    })
    expect(routerMock.replace).toHaveBeenCalledWith("/pair")
  })

  it("respects a custom redirectTo", async () => {
    const { result } = renderHook(() =>
      useCompanionSignOut({ prompt: PROMPT, redirectTo: "/welcome" })
    )
    await act(async () => {
      await result.current.signOut()
    })
    expect(routerMock.replace).toHaveBeenCalledWith("/welcome")
  })

  it("returns 'blocked: cancelled' when biometric is cancelled — no clear, no redirect", async () => {
    verifyMock.mockResolvedValueOnce({ kind: "cancelled" })
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))
    let outcome: Awaited<ReturnType<typeof result.current.signOut>> | null = null
    await act(async () => {
      outcome = await result.current.signOut()
    })
    expect(outcome).toEqual({ kind: "blocked", reason: "cancelled" })
    expect(anthropicSignOutMock).not.toHaveBeenCalled()
    expect(removeMock).not.toHaveBeenCalled()
    expect(routerMock.replace).not.toHaveBeenCalled()
  })

  it("returns 'blocked: lockout' when biometric reports lockout", async () => {
    verifyMock.mockResolvedValueOnce({ kind: "lockout" })
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))
    let outcome: Awaited<ReturnType<typeof result.current.signOut>> | null = null
    await act(async () => {
      outcome = await result.current.signOut()
    })
    expect(outcome).toEqual({ kind: "blocked", reason: "lockout" })
    expect(removeMock).not.toHaveBeenCalled()
  })

  it("returns 'blocked: error' carrying the message on verify failure", async () => {
    verifyMock.mockResolvedValueOnce({ kind: "error", message: "sensor offline" })
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))
    let outcome: Awaited<ReturnType<typeof result.current.signOut>> | null = null
    await act(async () => {
      outcome = await result.current.signOut()
    })
    expect(outcome).toEqual({
      kind: "blocked",
      reason: "error",
      message: "sensor offline",
    })
  })

  it("falls through 'unavailable' as a successful clear (devices without biometric)", async () => {
    verifyMock.mockResolvedValueOnce({ kind: "unavailable", reason: "not_enrolled" })
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))
    await act(async () => {
      await result.current.signOut()
    })
    expect(removeMock).toHaveBeenCalledTimes(1)
    expect(routerMock.replace).toHaveBeenCalledWith("/pair")
  })

  it("skips the biometric gate when policy.signOut is false", async () => {
    settingsRef.current = {
      biometricRequiredFor: { ...DEFAULT_BIOMETRIC_GUARD, signOut: false },
    }
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))
    await act(async () => {
      await result.current.signOut()
    })
    expect(verifyMock).not.toHaveBeenCalled()
    expect(removeMock).toHaveBeenCalledTimes(1)
  })

  it("does not clear credentials for unclassified unavailability", async () => {
    verifyMock.mockResolvedValueOnce({ kind: "unavailable" })
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))
    await act(async () => {
      expect(await result.current.signOut()).toEqual({ kind: "blocked", reason: "error" })
    })
    expect(removeMock).not.toHaveBeenCalled()
    expect(anthropicSignOutMock).not.toHaveBeenCalled()
  })

  it("rejects a second sign-out before React commits pending state", async () => {
    let finish!: (value: VerifyOutcome) => void
    verifyMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))
    await act(async () => {
      const first = result.current.signOut()
      expect(await result.current.signOut()).toMatchObject({ kind: "blocked", reason: "error" })
      // The pairing is settled before the prompt, so verify starts a tick later.
      await waitFor(() => expect(verifyMock).toHaveBeenCalledTimes(1))
      finish({ kind: "cancelled" })
      await first
    })
    expect(verifyMock).toHaveBeenCalledTimes(1)
    expect(removeMock).not.toHaveBeenCalled()
  })

  it("swallows anthropicSignOut failures so the pairing removal still runs", async () => {
    anthropicSignOutMock.mockRejectedValueOnce(new Error("vault offline"))
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))
    let outcome: Awaited<ReturnType<typeof result.current.signOut>> | null = null
    await act(async () => {
      outcome = await result.current.signOut()
    })
    expect(outcome).toEqual({ kind: "ok" })
    expect(removeMock).toHaveBeenCalledTimes(1)
    expect(routerMock.replace).toHaveBeenCalledWith("/pair")
  })

  it("toggles pending while the call is in flight", async () => {
    let resolveClear: (() => void) | null = null
    removeMock.mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          resolveClear = () => res()
        })
    )

    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))
    expect(result.current.pending).toBe(false)
    let promise: Promise<unknown>
    act(() => {
      promise = result.current.signOut()
    })
    await waitFor(() => expect(result.current.pending).toBe(true))
    act(() => {
      resolveClear?.()
    })
    await act(async () => {
      await promise!
    })
    expect(result.current.pending).toBe(false)
  })

  it("blocks and skips redirect when removing the pairing fails", async () => {
    removeMock.mockRejectedValueOnce(new Error("secure storage locked"))
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))
    let outcome: Awaited<ReturnType<typeof result.current.signOut>> | null = null
    await act(async () => {
      outcome = await result.current.signOut()
    })
    expect(outcome).toEqual({
      kind: "blocked",
      reason: "error",
      message: "secure storage locked",
    })
    expect(routerMock.replace).not.toHaveBeenCalled()
  })

  it("signs nothing out when the account switches while the prompt is open", async () => {
    let finish!: (value: VerifyOutcome) => void
    verifyMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))
    let pending!: Promise<unknown>
    act(() => {
      pending = result.current.signOut()
    })
    await waitFor(() => expect(verifyMock).toHaveBeenCalledTimes(1))
    // Account B becomes active (its own Host) before A's prompt resolves.
    setActiveRuntimeTargetContext("acct_b", "host-b")
    await act(async () => {
      finish({ kind: "verified" })
      expect(await pending).toEqual({ kind: "blocked", reason: "scope_changed" })
    })
    expect(removeMock).not.toHaveBeenCalled()
    expect(anthropicSignOutMock).not.toHaveBeenCalled()
    expect(routerMock.replace).not.toHaveBeenCalled()
  })

  it("removes the Host planned before the prompt, not whichever one is active later", async () => {
    let finish!: (value: VerifyOutcome) => void
    verifyMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))
    let pending!: Promise<unknown>
    act(() => {
      pending = result.current.signOut()
    })
    await waitFor(() => expect(verifyMock).toHaveBeenCalledTimes(1))
    // The book's active pointer moves without a route change.
    bookRef.active = hostB
    await act(async () => {
      finish({ kind: "verified" })
      await pending
    })
    expect(removeMock).toHaveBeenCalledWith(expect.objectContaining({ hostId: "host-a" }))
  })

  it("asks which saved Host takes over and switches to it", async () => {
    bookRef.hosts = [hostA, hostB]
    const chooseFallback = jest.fn(async () => "host-b")
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT, chooseFallback }))
    await act(async () => {
      expect(await result.current.signOut()).toEqual({ kind: "ok" })
    })
    expect(chooseFallback).toHaveBeenCalledWith([hostB])
    expect(removeMock).toHaveBeenCalledWith({
      accountId: "acct_a",
      hostId: "host-a",
      platform: "mobile",
      fallbackHostId: "host-b",
    })
    expect(routerMock.replace).toHaveBeenCalledWith("/")
  })

  it("cancels quietly when the fallback choice is dismissed", async () => {
    bookRef.hosts = [hostA, hostB]
    const { result } = renderHook(() =>
      useCompanionSignOut({ prompt: PROMPT, chooseFallback: async () => null })
    )
    await act(async () => {
      expect(await result.current.signOut()).toEqual({ kind: "blocked", reason: "cancelled" })
    })
    expect(verifyMock).not.toHaveBeenCalled()
    expect(removeMock).not.toHaveBeenCalled()
  })

  it("refuses to guess a successor when other Hosts are saved and no chooser is given", async () => {
    bookRef.hosts = [hostA, hostB]
    const { result } = renderHook(() => useCompanionSignOut({ prompt: PROMPT }))
    await act(async () => {
      expect(await result.current.signOut()).toEqual({
        kind: "blocked",
        reason: "fallback_invalid",
      })
    })
    expect(removeMock).not.toHaveBeenCalled()
  })
})
