/**
 * @jest-environment jsdom
 */

import { renderHook } from "@testing-library/react"

import { PluginSettingsError } from "@/lib/plugin/core/plugin-settings-error"

import { usePluginSettingsErrorText } from "./use-plugin-settings-error-text"

jest.mock("next-intl", () => ({
  useTranslations:
    (namespace: string) => (key: string, values?: Record<string, string | number>) =>
      values ? `${namespace}.${key} ${JSON.stringify(values)}` : `${namespace}.${key}`,
}))

function textOf(error: unknown): string {
  const { result } = renderHook(() => usePluginSettingsErrorText())
  return result.current(error)
}

describe("usePluginSettingsErrorText", () => {
  it.each([
    ["not-installed", "notInstalled"],
    ["mirrored-client", "mirroredClient"],
    ["unknown-tool", "unknownTool"],
    ["secret-store-unavailable", "secretStoreUnavailable"],
    ["workspace-unavailable", "workspaceUnavailable"],
    ["not-a-member", "notAMember"],
    ["invalid-path", "invalidPath"],
    ["no-config-test", "noConfigTest"],
    ["environment-unsupported", "environmentUnsupported"],
  ] as const)("translates %s by its code, not its English message", (code, key) => {
    const error = new PluginSettingsError(code, "p", "English log line")
    expect(textOf(error)).toBe(`plugins.settingsErrors.${key}`)
  })

  it("names the refused allowlist entries", () => {
    const error = new PluginSettingsError("invalid-domain", "p", "x", {
      details: { invalid: ["bad host:80"], undeclared: ["other.example"] },
    })
    expect(textOf(error)).toBe(
      'plugins.settingsErrors.invalidDomain {"entries":"bad host:80, other.example"}'
    )
  })

  it("names the fields that fail the schema", () => {
    const error = new PluginSettingsError("invalid-config", "p", "x", {
      details: { fields: ["token", "limit"] },
    })
    expect(textOf(error)).toBe('plugins.settingsErrors.invalidConfig {"fields":"token, limit"}')
  })

  it("keeps the message of an error that is not a settings error", () => {
    expect(textOf(new Error("disk full"))).toBe(
      'plugins.settingsErrors.unknown {"message":"disk full"}'
    )
    expect(textOf("")).toBe("plugins.settingsErrors.unknownEmpty")
  })
})
