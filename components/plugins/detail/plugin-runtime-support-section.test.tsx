/** @jest-environment jsdom */
jest.mock("next-intl", () => {
  const messages = {
    plugins: { auth: jest.requireActual("@/i18n/messages/en/plugins/auth.json") },
    settings: {
      sandbox: jest.requireActual("@/i18n/messages/en/settings/sandbox.json"),
      externalServices: jest.requireActual("@/i18n/messages/en/settings/externalServices.json"),
    },
  }
  return {
    useLocale: () => "en",
    useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) => {
      const value = `${namespace}.${key}`
        .split(".")
        .reduce<unknown>(
          (item, segment) =>
            item && typeof item === "object"
              ? (item as Record<string, unknown>)[segment]
              : undefined,
          messages
        )
      return Object.entries(values ?? {}).reduce(
        (text, [name, replacement]) => text.replaceAll(`{${name}}`, String(replacement)),
        typeof value === "string" ? value : key
      )
    },
    NextIntlClientProvider: ({ children }: { children: import("react").ReactNode }) => children,
  }
})
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import auth from "@/i18n/messages/en/plugins/auth.json"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import { PluginRuntimeSupportSection } from "./plugin-runtime-support-section"
let mockProfile = "tauri"
let mockGateway = "tauri"
const mockAvailability = jest.fn()
const mockRefresh = jest.fn()
jest.mock("@/hooks/plugins/use-external-service-runtime-profile", () => ({
  useExternalServiceRuntimeProfile: () => ({ local: mockProfile, gateway: mockGateway }),
}))
jest.mock("@/lib/plugin/character-pack/platform-availability", () => ({
  currentRuntimeProfile: () => mockProfile,
}))
jest.mock("@/hooks/sandbox/use-sandbox-runtime-availability", () => ({
  useSandboxRuntimeAvailability: () => mockAvailability(),
}))
jest.mock("@/lib/ai/code-mode/sandbox-status", () => ({
  refreshCodeSandboxStatus: () => mockRefresh(),
}))
it("lists every declared provider and method, including dormant device-code on desktop", async () => {
  render(
    <NextIntlClientProvider locale="en" messages={{ plugins: { auth } }}>
      <PluginRuntimeSupportSection
        manifest={
          {
            id: "auth",
            authProviders: [
              { id: "vendor", label: "Vendor", methods: ["oauth-pkce", "api-key", "device-code"] },
            ],
          } as PluginManifest
        }
      />
    </NextIntlClientProvider>
  )
  await userEvent.click(screen.getByText("Runtime support (tauri)"))
  expect(screen.getAllByRole("listitem")).toHaveLength(3)
  expect(screen.getByText(/Device code.*Not available yet.*Unavailable/)).toBeVisible()
  expect(screen.getByText("Use another sign-in method")).toBeVisible()
})

describe("sandboxed tools readiness", () => {
  const manifest = { id: "cognia-sandboxed-tools" } as PluginManifest

  it.each<[string, string, RegExp]>([
    ["browser", "browser", /plain browser/i],
    ["browser", "tauri", /paired Host/i],
    ["mobile", "tauri", /unavailable on mobile/i],
  ])("explains the limits of a %s client with a %s gateway", (profile, gateway, reason) => {
    mockProfile = profile
    mockGateway = gateway
    render(<PluginRuntimeSupportSection manifest={manifest} />)
    expect(screen.getByRole("status")).toHaveTextContent(reason)
    expect(mockAvailability).not.toHaveBeenCalled()
  })

  it("shows active probe results and offers an explicit retry on a local Host", async () => {
    mockProfile = mockGateway = "tauri"
    mockAvailability.mockReturnValue({ os: { available: false, reason: "probe-failed" } })
    const view = render(<PluginRuntimeSupportSection manifest={manifest} />)
    expect(screen.getByRole("status")).toHaveTextContent(/check failed/i)
    await userEvent.click(screen.getByRole("button", { name: "Check again" }))
    expect(mockRefresh).toHaveBeenCalledTimes(1)

    mockAvailability.mockReturnValue({ os: { available: true, backend: "linux-bwrap" } })
    view.rerender(<PluginRuntimeSupportSection manifest={manifest} />)
    expect(screen.getByRole("status")).toHaveTextContent(/verified.*linux-bwrap/i)
  })
})
