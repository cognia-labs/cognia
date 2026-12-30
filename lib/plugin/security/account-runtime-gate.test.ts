import { runRuntimeTargetTransition } from "@/lib/runtime/runtime-target-lifecycle"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import {
  capturePluginRuntimeOwner,
  canCapturePluginRuntimeOwner,
  activatePluginRuntimeAccount,
  capturePluginAccountGuard,
  blockPluginRuntimeAccount,
  clearPluginRuntimeAccount,
  pluginRuntimeAccountAvailable,
  getPluginRuntimeAccountId,
  getPluginRuntimeAccountRevision,
  subscribePluginRuntimeAccount,
} from "./account-runtime-gate"

beforeEach(() => clearPluginRuntimeAccount())
afterEach(() => {
  clearPluginRuntimeAccount()
  clearActiveRuntimeTargetContext()
})

it("notifies active account transitions synchronously after publishing their revision", () => {
  const seen: [number, string | null][] = []
  const initial = getPluginRuntimeAccountRevision()
  const stop = subscribePluginRuntimeAccount(() =>
    seen.push([getPluginRuntimeAccountRevision(), getPluginRuntimeAccountId()])
  )
  try {
    expect(seen).toEqual([])
    activatePluginRuntimeAccount("acct_a")
    blockPluginRuntimeAccount("acct_b")
    blockPluginRuntimeAccount("acct_a")
    activatePluginRuntimeAccount("acct_a")
    clearPluginRuntimeAccount()
    expect(seen).toEqual([
      [initial + 1, "acct_a"],
      [initial + 2, null],
      [initial + 3, "acct_a"],
      [initial + 4, null],
    ])
  } finally {
    stop()
  }
  activatePluginRuntimeAccount("acct_b")
  expect(seen).toHaveLength(4)
})

function available(requireTarget?: boolean) {
  const owner = capturePluginRuntimeOwner({ requireTarget })
  owner.dispose()
  expect(canCapturePluginRuntimeOwner({ requireTarget })).toBe(!owner.signal.aborted)
  return !owner.signal.aborted
}

it("admits targetless headless accounts only while unlocked and bound to no other target", () => {
  expect(available()).toBe(false)
  activatePluginRuntimeAccount("acct_a")
  expect(available()).toBe(true)
  expect(available(true)).toBe(false)
  setActiveRuntimeTargetContext("acct_b", "host")
  expect(available(false)).toBe(false)
  setActiveRuntimeTargetContext("acct_a", "host")
  expect(available(true)).toBe(true)
  blockPluginRuntimeAccount()
  expect(available()).toBe(false)
})

it("withdraws active runs at the first owner transition without reviving them on a return", async () => {
  activatePluginRuntimeAccount("acct_a")
  setActiveRuntimeTargetContext("acct_a", "first")
  const done = capturePluginRuntimeOwner()
  done.dispose()
  const active = capturePluginRuntimeOwner()
  const controller = jest.fn()
  active.signal.addEventListener("abort", controller)
  await runRuntimeTargetTransition(async () => {
    expect(active.signal.aborted).toBe(true)
    const pending = capturePluginRuntimeOwner()
    expect(pending.signal.aborted).toBe(true)
    expect(canCapturePluginRuntimeOwner()).toBe(false)
    pending.dispose()
  })
  const changed = capturePluginRuntimeOwner()
  setActiveRuntimeTargetContext("acct_a", "second")
  setActiveRuntimeTargetContext("acct_a", "first")
  expect(changed.signal.aborted).toBe(true)
  const accountOnly = capturePluginRuntimeOwner()
  activatePluginRuntimeAccount("acct_a")
  expect(accountOnly.signal.aborted).toBe(true)
  expect(done.signal.aborted).toBe(false)
  expect(controller).toHaveBeenCalledTimes(1)
  for (const owner of [active, changed, accountOnly]) owner.dispose()
})

it("connects an unlocked renderer only to its own active Host", () => {
  expect(available(true)).toBe(false)
  activatePluginRuntimeAccount("acct_a")
  expect(available(true)).toBe(false)
  setActiveRuntimeTargetContext("acct_b", "host")
  expect(available(true)).toBe(false)
  setActiveRuntimeTargetContext("acct_a", "host")
  expect(available(true)).toBe(true)
  blockPluginRuntimeAccount()
  expect(available(true)).toBe(false)
})

it("fails closed until an account is activated and blocks immediately during teardown", () => {
  expect(pluginRuntimeAccountAvailable()).toBe(false)
  expect(getPluginRuntimeAccountId()).toBeNull()

  activatePluginRuntimeAccount("acct_a")
  expect(pluginRuntimeAccountAvailable()).toBe(true)
  expect(getPluginRuntimeAccountId()).toBe("acct_a")
  const revision = getPluginRuntimeAccountRevision()

  blockPluginRuntimeAccount("acct_a")
  expect(pluginRuntimeAccountAvailable()).toBe(false)
  expect(getPluginRuntimeAccountId()).toBeNull()
  expect(getPluginRuntimeAccountRevision()).toBeGreaterThan(revision)
})

it("does not let a stale account teardown block the current account", () => {
  activatePluginRuntimeAccount("acct_b")
  blockPluginRuntimeAccount("acct_a")
  expect(pluginRuntimeAccountAvailable()).toBe(true)
})

it("invalidates deferred work even when the same profile unlocks again", () => {
  expect(capturePluginAccountGuard()).toThrow(expect.objectContaining({ name: "AbortError" }))
  activatePluginRuntimeAccount("acct_a")
  const assertCurrent = capturePluginAccountGuard()
  expect(assertCurrent).not.toThrow()
  blockPluginRuntimeAccount()
  activatePluginRuntimeAccount("acct_a")
  expect(assertCurrent).toThrow(expect.objectContaining({ name: "AbortError" }))
})
