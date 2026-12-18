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

// The hook reads the pairing from the credential book and removes exactly the
// named Host through `removeCompanionHost` (remote revoke first, then local
// erase) — mock both seams. The runtime-target context is the real module, so
// its revision behaves exactly as in production.
const removeMock: jest.Mock<Promise<void>, [unknown]> = jest.fn(
  async (_input: unknown) => undefined
)
jest.mock("@/lib/companion/host-removal", () => ({
  removeCompanionHost: (input: unknown) => removeMock(input),
}))

interface FakeHost {
  hostId: string
  label: string
}
const hostA: FakeHost = { hostId: "host-a", label: "Studio" }
const hostB: FakeHost = { hostId: "host-b", label: "Laptop" }
const hostC: FakeHost = { hostId: "host-c", label: "" }
const bookRef: { active: FakeHost | null; hosts: FakeHost[]; failReads: boolean } = {
  active: hostA,
  hosts: [hostA],
  failReads: false,
}
jest.mock("@/lib/companion/credential-book", () => ({
  companionCredentialBook: () => ({
    getActive: async () => {
      if (bookRef.failReads) throw new Error("secure storage locked")
      return bookRef.active
    },
    list: async () => {
      if (bookRef.failReads) throw new Error("secure storage locked")
      return bookRef.hosts
    },
  }),
}))

jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => "mobile" }))

// The subscription credential is a separate object: disconnecting a Host must
// never clear it. Mocked so a regression that starts calling it is caught.
const anthropicSignOutMock: jest.Mock<Promise<void>, []> = jest.fn(async () => undefined)
jest.mock("@/lib/subscription/anthropic/hooks", () => ({
  useActiveAnthropicCredential: () => ({ signOut: anthropicSignOutMock }),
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
  getRuntimeTargetContextRevision,
  getRuntimeTargetScopeKey,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import {
  useCompanionSignOut,
  type CompanionHostSummary,
  type SignOutOutcome,
  type UseCompanionSignOutResult,
} from "./use-companion-sign-out"

beforeEach(() => {
  routerMock.replace.mockClear()
  verifyMock.mockReset()
  verifyMock.mockResolvedValue({ kind: "verified" })
  removeMock.mockReset()
  removeMock.mockResolvedValue(undefined)
  anthropicSignOutMock.mockClear()
  bookRef.active = hostA
  bookRef.hosts = [hostA]
  bookRef.failReads = false
  setActiveRuntimeTargetContext("acct_a", "host-a")
  settingsRef.current = { biometricRequiredFor: { ...DEFAULT_BIOMETRIC_GUARD } }
})

afterEach(() => clearActiveRuntimeTargetContext())

const PROMPT = (host: CompanionHostSummary) => ({
  reason: `Confirm to disconnect ${host.label}`,
  title: `Disconnect ${host.label}`,
})

async function renderLoaded(options: { redirectTo?: string } = {}) {
  const rendered = renderHook(() => useCompanionSignOut({ prompt: PROMPT, ...options }))
  await waitFor(() => expect(rendered.result.current.loading).toBe(false))
  return rendered
}

/** Confirm the plan the hook currently offers, as the dialog does. */
function requestFor(
  result: { current: UseCompanionSignOutResult },
  fallbackHostId?: string
): Parameters<UseCompanionSignOutResult["signOut"]>[0] {
  const plan = result.current.plan
  if (!plan) throw new Error("no plan loaded")
  return {
    hostId: plan.host.hostId,
    revision: plan.revision,
    ...(fallbackHostId ? { fallbackHostId } : {}),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("useCompanionSignOut — plan", () => {
  it("names the active Host and the saved Hosts that could take over", async () => {
    bookRef.hosts = [hostA, hostB, hostC]
    const { result } = await renderLoaded()

    expect(result.current.plan).toEqual({
      localAccountId: "acct_a",
      host: { hostId: "host-a", label: "Studio" },
      active: true,
      activeHost: null,
      // A Host without a label is named by its id.
      alternatives: [
        { hostId: "host-b", label: "Laptop" },
        { hostId: "host-c", label: "host-c" },
      ],
      revision: expect.any(Number),
    })
  })

  it("offers nothing when no Host is paired, and refuses a late request as no_host", async () => {
    bookRef.active = null
    bookRef.hosts = []
    const { result } = await renderLoaded()
    expect(result.current.plan).toBeNull()

    let outcome: SignOutOutcome | null = null
    await act(async () => {
      outcome = await result.current.signOut({
        hostId: "host-a",
        revision: getRuntimeTargetContextRevision(),
      })
    })
    expect(outcome).toEqual({ kind: "blocked", reason: "no_host" })
    expect(verifyMock).not.toHaveBeenCalled()
    expect(removeMock).not.toHaveBeenCalled()
    expect(routerMock.replace).not.toHaveBeenCalled()
  })

  it("reports a failed read and recovers on a manual reload", async () => {
    bookRef.failReads = true
    const { result } = await renderLoaded()
    expect(result.current.plan).toBeNull()
    expect(result.current.loadError).toBe("secure storage locked")

    bookRef.failReads = false
    await act(async () => {
      await result.current.reload()
    })
    expect(result.current.loadError).toBeNull()
    expect(result.current.plan?.host.hostId).toBe("host-a")
  })

  it("re-reads the plan when the routed Host changes", async () => {
    bookRef.hosts = [hostA, hostB]
    const { result } = await renderLoaded()
    const before = result.current.plan!.revision

    bookRef.active = hostB
    act(() => setActiveRuntimeTargetContext("acct_a", "host-b"))

    await waitFor(() => expect(result.current.plan?.host.hostId).toBe("host-b"))
    expect(result.current.plan!.revision).toBeGreaterThan(before)
  })
})

describe("useCompanionSignOut — disconnecting", () => {
  it("verifies, removes the sole Host and returns to pairing without touching the subscription", async () => {
    const { result } = await renderLoaded()

    let outcome: SignOutOutcome | null = null
    await act(async () => {
      outcome = await result.current.signOut(requestFor(result))
    })

    expect(outcome).toEqual({
      kind: "ok",
      host: { hostId: "host-a", label: "Studio" },
      activeHost: null,
    })
    expect(verifyMock).toHaveBeenCalledWith({
      reason: "Confirm to disconnect Studio",
      title: "Disconnect Studio",
    })
    expect(removeMock).toHaveBeenCalledWith({
      localAccountId: "acct_a",
      hostId: "host-a",
      platform: "mobile",
    })
    expect(routerMock.replace).toHaveBeenCalledWith("/pair")
    expect(anthropicSignOutMock).not.toHaveBeenCalled()
  })

  it("respects a custom redirectTo", async () => {
    const { result } = await renderLoaded({ redirectTo: "/welcome" })
    await act(async () => {
      await result.current.signOut(requestFor(result))
    })
    expect(routerMock.replace).toHaveBeenCalledWith("/welcome")
  })

  it("hands over to the chosen saved Host and returns home on it", async () => {
    bookRef.hosts = [hostA, hostB]
    const { result } = await renderLoaded()

    let outcome: SignOutOutcome | null = null
    await act(async () => {
      outcome = await result.current.signOut(requestFor(result, "host-b"))
    })

    expect(outcome).toEqual({
      kind: "ok",
      host: { hostId: "host-a", label: "Studio" },
      activeHost: { hostId: "host-b", label: "Laptop" },
    })
    expect(removeMock).toHaveBeenCalledWith({
      localAccountId: "acct_a",
      hostId: "host-a",
      platform: "mobile",
      fallbackHostId: "host-b",
    })
    expect(routerMock.replace).toHaveBeenCalledWith("/")
  })

  it("refuses to guess a successor when other Hosts are saved and none was chosen", async () => {
    bookRef.hosts = [hostA, hostB]
    const { result } = await renderLoaded()
    await act(async () => {
      expect(await result.current.signOut(requestFor(result))).toEqual({
        kind: "blocked",
        reason: "fallback_invalid",
      })
      expect(await result.current.signOut(requestFor(result, "host-z"))).toEqual({
        kind: "blocked",
        reason: "fallback_invalid",
      })
    })
    expect(verifyMock).not.toHaveBeenCalled()
    expect(removeMock).not.toHaveBeenCalled()
  })

  it("does not turn a vanished successor into going unpaired", async () => {
    bookRef.hosts = [hostA, hostB]
    const { result } = await renderLoaded()
    const request = requestFor(result, "host-b")
    // Host B is forgotten elsewhere without the routed Host moving.
    bookRef.hosts = [hostA]
    await act(async () => {
      expect(await result.current.signOut(request)).toEqual({
        kind: "blocked",
        reason: "fallback_invalid",
      })
    })
    expect(removeMock).not.toHaveBeenCalled()
  })

  it("refuses a confirmation made against a routing context that has since moved", async () => {
    bookRef.hosts = [hostA, hostB]
    const { result } = await renderLoaded()
    const request = requestFor(result, "host-b")
    act(() => setActiveRuntimeTargetContext("acct_a", "host-b"))
    await act(async () => {
      expect(await result.current.signOut(request)).toEqual({
        kind: "blocked",
        reason: "scope_changed",
      })
    })
    expect(verifyMock).not.toHaveBeenCalled()
    expect(removeMock).not.toHaveBeenCalled()
  })

  it("does not execute the old confirmation after A → B → A during the prompt", async () => {
    // Explicit generations make the scope key of the second A identical to the
    // first — exactly what the outbound runner installs.
    setActiveRuntimeTargetContext("acct_a", "host-a", 0)
    bookRef.hosts = [hostA, hostB]
    const { result } = await renderLoaded()
    const keyBefore = getRuntimeTargetScopeKey()
    const prompt = deferred<VerifyOutcome>()
    verifyMock.mockImplementationOnce(() => prompt.promise)

    let pending!: Promise<SignOutOutcome>
    act(() => {
      pending = result.current.signOut(requestFor(result, "host-b"))
    })
    await waitFor(() => expect(verifyMock).toHaveBeenCalledTimes(1))
    act(() => {
      setActiveRuntimeTargetContext("acct_a", "host-b", 0)
      setActiveRuntimeTargetContext("acct_a", "host-a", 0)
    })
    expect(getRuntimeTargetScopeKey()).toBe(keyBefore)

    await act(async () => {
      prompt.resolve({ kind: "verified" })
      expect(await pending).toEqual({ kind: "blocked", reason: "scope_changed" })
    })
    expect(removeMock).not.toHaveBeenCalled()
    expect(routerMock.replace).not.toHaveBeenCalled()
  })

  it("signs nothing out when the account switches while the prompt is open", async () => {
    const { result } = await renderLoaded()
    const prompt = deferred<VerifyOutcome>()
    verifyMock.mockImplementationOnce(() => prompt.promise)
    let pending!: Promise<SignOutOutcome>
    act(() => {
      pending = result.current.signOut(requestFor(result))
    })
    await waitFor(() => expect(verifyMock).toHaveBeenCalledTimes(1))
    act(() => setActiveRuntimeTargetContext("acct_b", "host-b"))
    await act(async () => {
      prompt.resolve({ kind: "verified" })
      expect(await pending).toEqual({ kind: "blocked", reason: "scope_changed" })
    })
    expect(removeMock).not.toHaveBeenCalled()
    expect(routerMock.replace).not.toHaveBeenCalled()
  })

  it("removes the Host that was confirmed, not whichever one the book points at later", async () => {
    const { result } = await renderLoaded()
    const prompt = deferred<VerifyOutcome>()
    verifyMock.mockImplementationOnce(() => prompt.promise)
    let pending!: Promise<SignOutOutcome>
    act(() => {
      pending = result.current.signOut(requestFor(result))
    })
    await waitFor(() => expect(verifyMock).toHaveBeenCalledTimes(1))
    // The book's active pointer moves without a routing change.
    bookRef.active = hostB
    await act(async () => {
      prompt.resolve({ kind: "verified" })
      await pending
    })
    expect(removeMock).toHaveBeenCalledWith(expect.objectContaining({ hostId: "host-a" }))
  })
})

describe("useCompanionSignOut — biometric gate", () => {
  it.each([
    [{ kind: "cancelled" } as VerifyOutcome, { kind: "blocked", reason: "cancelled" }],
    [{ kind: "lockout" } as VerifyOutcome, { kind: "blocked", reason: "lockout" }],
    [
      { kind: "error", message: "sensor offline" } as VerifyOutcome,
      { kind: "blocked", reason: "error", message: "sensor offline" },
    ],
    [{ kind: "unavailable" } as VerifyOutcome, { kind: "blocked", reason: "error" }],
  ])("refuses on %j with nothing removed", async (verdict, expected) => {
    verifyMock.mockResolvedValueOnce(verdict)
    const { result } = await renderLoaded()
    await act(async () => {
      expect(await result.current.signOut(requestFor(result))).toEqual(expected)
    })
    expect(removeMock).not.toHaveBeenCalled()
    expect(routerMock.replace).not.toHaveBeenCalled()
  })

  it("passes devices without enrolled biometrics through", async () => {
    verifyMock.mockResolvedValueOnce({ kind: "unavailable", reason: "not_enrolled" })
    const { result } = await renderLoaded()
    await act(async () => {
      await result.current.signOut(requestFor(result))
    })
    expect(removeMock).toHaveBeenCalledTimes(1)
  })

  it("skips the prompt when policy.signOut is off", async () => {
    settingsRef.current = {
      biometricRequiredFor: { ...DEFAULT_BIOMETRIC_GUARD, signOut: false },
    }
    const { result } = await renderLoaded()
    await act(async () => {
      await result.current.signOut(requestFor(result))
    })
    expect(verifyMock).not.toHaveBeenCalled()
    expect(removeMock).toHaveBeenCalledTimes(1)
  })
})

describe("useCompanionSignOut — in flight", () => {
  it("answers a repeated confirm before React commits pending state with in_flight", async () => {
    const prompt = deferred<VerifyOutcome>()
    verifyMock.mockImplementationOnce(() => prompt.promise)
    const { result } = await renderLoaded()
    const request = requestFor(result)
    await act(async () => {
      const first = result.current.signOut(request)
      expect(await result.current.signOut(request)).toEqual({
        kind: "blocked",
        reason: "in_flight",
      })
      await waitFor(() => expect(verifyMock).toHaveBeenCalledTimes(1))
      prompt.resolve({ kind: "verified" })
      expect(await first).toMatchObject({ kind: "ok" })
    })
    expect(verifyMock).toHaveBeenCalledTimes(1)
    expect(removeMock).toHaveBeenCalledTimes(1)
  })

  it("cancels before verification passes with nothing changed", async () => {
    const prompt = deferred<VerifyOutcome>()
    verifyMock.mockImplementationOnce(() => prompt.promise)
    const { result } = await renderLoaded()
    let pending!: Promise<SignOutOutcome>
    act(() => {
      pending = result.current.signOut(requestFor(result))
    })
    await waitFor(() => expect(result.current.phase).toBe("verifying"))
    expect(result.current.cancel()).toBe(true)
    await act(async () => {
      prompt.resolve({ kind: "verified" })
      expect(await pending).toEqual({ kind: "blocked", reason: "cancelled" })
    })
    expect(removeMock).not.toHaveBeenCalled()
    expect(routerMock.replace).not.toHaveBeenCalled()
    expect(result.current.phase).toBe("idle")
  })

  it("cannot cancel once the removal is submitted, and settles on its result", async () => {
    const removal = deferred<void>()
    removeMock.mockImplementationOnce(() => removal.promise)
    const { result } = await renderLoaded()
    expect(result.current.pending).toBe(false)
    let pending!: Promise<SignOutOutcome>
    act(() => {
      pending = result.current.signOut(requestFor(result))
    })
    await waitFor(() => expect(result.current.phase).toBe("removing"))
    expect(result.current.pending).toBe(true)
    expect(result.current.cancel()).toBe(false)
    await act(async () => {
      removal.resolve()
      expect(await pending).toMatchObject({ kind: "ok" })
    })
    expect(result.current.phase).toBe("idle")
    expect(result.current.pending).toBe(false)
  })

  it("withdraws an unsubmitted confirmation when the control unmounts", async () => {
    const prompt = deferred<VerifyOutcome>()
    verifyMock.mockImplementationOnce(() => prompt.promise)
    const { result, unmount } = await renderLoaded()
    let pending!: Promise<SignOutOutcome>
    act(() => {
      pending = result.current.signOut(requestFor(result))
    })
    await waitFor(() => expect(verifyMock).toHaveBeenCalledTimes(1))
    unmount()
    prompt.resolve({ kind: "verified" })
    expect(await pending).toEqual({ kind: "blocked", reason: "cancelled" })
    expect(removeMock).not.toHaveBeenCalled()
  })
})

describe("useCompanionSignOut — failures after submission", () => {
  it("reports 'now on B, A still paired' and keeps a retry on A, never on B", async () => {
    bookRef.hosts = [hostA, hostB]
    // The switch to the successor lands, then A's revocation times out.
    removeMock.mockImplementationOnce(async () => {
      bookRef.active = hostB
      setActiveRuntimeTargetContext("acct_a", "host-b")
      throw new Error("Request timed out")
    })
    const { result } = await renderLoaded()

    let outcome: SignOutOutcome | null = null
    await act(async () => {
      outcome = await result.current.signOut(requestFor(result, "host-b"))
    })

    expect(outcome).toEqual({
      kind: "failed",
      host: { hostId: "host-a", label: "Studio" },
      state: "switched",
      activeHost: { hostId: "host-b", label: "Laptop" },
      message: "Request timed out",
      retry: {
        localAccountId: "acct_a",
        host: { hostId: "host-a", label: "Studio" },
        active: false,
        activeHost: { hostId: "host-b", label: "Laptop" },
        alternatives: [{ hostId: "host-b", label: "Laptop" }],
        revision: expect.any(Number),
      },
    })
    expect(routerMock.replace).not.toHaveBeenCalled()
    // The control stays on A although B is the active Host now, including
    // across later routing changes.
    expect(result.current.plan?.host.hostId).toBe("host-a")
    act(() => setActiveRuntimeTargetContext("acct_a", "host-b", 42))
    const moved = getRuntimeTargetContextRevision()
    await waitFor(() => expect(result.current.plan?.revision).toBe(moved))
    expect(result.current.plan?.host.hostId).toBe("host-a")
    expect(result.current.plan?.active).toBe(false)

    // The retry names A explicitly; B stays where it is.
    await act(async () => {
      outcome = await result.current.signOut(requestFor(result))
    })
    expect(outcome).toEqual({
      kind: "ok",
      host: { hostId: "host-a", label: "Studio" },
      activeHost: { hostId: "host-b", label: "Laptop" },
    })
    expect(removeMock).toHaveBeenLastCalledWith({
      localAccountId: "acct_a",
      hostId: "host-a",
      platform: "mobile",
    })
    expect(routerMock.replace).not.toHaveBeenCalled()

    // Once A is gone the control follows the active Host again.
    bookRef.hosts = [hostB]
    await act(async () => {
      await result.current.reload()
    })
    expect(result.current.plan?.host.hostId).toBe("host-b")
  })

  it("reports an unreachable Host with nothing moved as unchanged", async () => {
    removeMock.mockRejectedValueOnce(new Error("offline"))
    const { result } = await renderLoaded()
    let outcome: SignOutOutcome | null = null
    await act(async () => {
      outcome = await result.current.signOut(requestFor(result))
    })
    expect(outcome).toMatchObject({
      kind: "failed",
      state: "unchanged",
      activeHost: null,
      message: "offline",
      retry: { host: { hostId: "host-a" }, active: true },
    })
    expect(routerMock.replace).not.toHaveBeenCalled()
  })

  it("reports a pairing that is gone although a later local step failed", async () => {
    removeMock.mockImplementationOnce(async () => {
      bookRef.active = null
      bookRef.hosts = []
      clearActiveRuntimeTargetContext()
      throw new Error("transport suspend failed")
    })
    const { result } = await renderLoaded()
    let outcome: SignOutOutcome | null = null
    await act(async () => {
      outcome = await result.current.signOut(requestFor(result))
    })
    expect(outcome).toEqual({
      kind: "failed",
      host: { hostId: "host-a", label: "Studio" },
      state: "removed",
      activeHost: null,
      message: "transport suspend failed",
      retry: null,
    })
    expect(routerMock.replace).not.toHaveBeenCalled()
  })

  it("says the result is unknown when the re-read fails too", async () => {
    removeMock.mockImplementationOnce(async () => {
      bookRef.failReads = true
      throw new Error("offline")
    })
    const { result } = await renderLoaded()
    let outcome: SignOutOutcome | null = null
    await act(async () => {
      outcome = await result.current.signOut(requestFor(result))
    })
    expect(outcome).toEqual({
      kind: "failed",
      host: { hostId: "host-a", label: "Studio" },
      state: "unknown",
      activeHost: null,
      message: "offline",
      retry: null,
    })
    // The write is never retried on its own.
    expect(removeMock).toHaveBeenCalledTimes(1)
  })

  it("returns to following the active Host when the failed attempt is dismissed", async () => {
    bookRef.hosts = [hostA, hostB]
    removeMock.mockImplementationOnce(async () => {
      bookRef.active = hostB
      setActiveRuntimeTargetContext("acct_a", "host-b")
      throw new Error("offline")
    })
    const { result } = await renderLoaded()
    await act(async () => {
      await result.current.signOut(requestFor(result, "host-b"))
    })
    expect(result.current.plan?.host.hostId).toBe("host-a")

    act(() => result.current.resetTarget())
    await waitFor(() => expect(result.current.plan?.host.hostId).toBe("host-b"))
  })
})
