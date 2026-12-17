import {
  activatePluginRuntimeAccount,
  capturePluginAccountGuard,
  blockPluginRuntimeAccount,
  clearPluginRuntimeAccount,
  pluginRuntimeAccountAvailable,
  getPluginRuntimeAccountId,
  getPluginRuntimeAccountRevision,
} from "./account-runtime-gate"

beforeEach(() => clearPluginRuntimeAccount())
afterEach(() => clearPluginRuntimeAccount())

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
