/** @jest-environment jsdom */

jest.mock("@/lib/platform/detect", () => ({
  isTauri: () => true,
  isCliHost: () => false,
}))
jest.mock("@/lib/accounts/active-account-id", () => ({ getActiveAccountId: () => "acct" }))
jest.mock("@/lib/db/plugins", () => ({
  getPlugin: jest.fn(async () => undefined),
  updatePluginUserOverrides: jest.fn(),
}))

import { act, renderHook } from "@testing-library/react"

import {
  __resetPluginConfigReferencesForTesting,
  __setPluginConfigReferenceBackendsForTesting,
  readPluginConfigSecret,
  refreshPluginConfigEnvironment,
} from "@/lib/plugin/core/config-references"
import {
  __resetPluginUserOverridesForTesting,
  __setPluginUserOverridesForTesting,
  forgetPluginUserOverrides,
} from "@/lib/plugin/core/plugin-user-overrides"

import { usePluginConfigValueDescription } from "./use-plugin-config-value-description"

beforeEach(() => {
  __resetPluginConfigReferencesForTesting()
  __resetPluginUserOverridesForTesting()
  __setPluginConfigReferenceBackendsForTesting({
    env: {
      supported: () => true,
      read: async (names) => Object.fromEntries(names.map((n) => [n, "v"])),
    },
    secrets: {
      read: async () => "secret",
      write: async () => undefined,
      remove: async () => undefined,
    },
  })
})

describe("usePluginConfigValueDescription", () => {
  it("describes a literal", () => {
    const { result } = renderHook(() => usePluginConfigValueDescription("p", "model", "gpt"))
    expect(result.current).toEqual({ kind: "literal", resolved: true })
  })

  it("follows the keychain cache", async () => {
    const { result } = renderHook(() =>
      usePluginConfigValueDescription("p", ["apiKey"], "$KEYCHAIN")
    )
    expect(result.current).toEqual({ kind: "keychain", resolved: false, reason: "pending" })
    await act(async () => {
      await readPluginConfigSecret("p", "apiKey")
      await refreshPluginConfigEnvironment(["ANY"])
    })
    expect(result.current).toEqual({ kind: "keychain", resolved: true })
  })

  it("follows approvals and the environment cache", async () => {
    const { result } = renderHook(() =>
      usePluginConfigValueDescription("p", "endpoint", "$ENV:HOST")
    )
    expect(result.current.reason).toBe("not-approved")
    await act(async () => {
      __setPluginUserOverridesForTesting("p", {
        envReferences: [{ path: ["endpoint"], name: "HOST" }],
      })
      await refreshPluginConfigEnvironment(["HOST"])
    })
    expect(result.current).toEqual({ kind: "env", envName: "HOST", resolved: true })
    act(() => forgetPluginUserOverrides("p"))
    expect(result.current.reason).toBe("not-approved")
  })

  it("keeps the same object while nothing it shows changed", async () => {
    const { result, rerender } = renderHook(() =>
      usePluginConfigValueDescription("p", "model", "gpt")
    )
    const first = result.current
    await act(async () => {
      await refreshPluginConfigEnvironment(["OTHER"])
    })
    rerender()
    expect(result.current).toBe(first)
  })
})
