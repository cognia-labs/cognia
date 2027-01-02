/** @jest-environment jsdom */
import { fireEvent, screen } from "@testing-library/react"

const mockTranslate = jest.fn((key: string) => key)
jest.mock("@/lib/plugin/api/use-plugin-translations", () => ({
  usePluginTranslations: () => mockTranslate,
}))

import en from "@/i18n/messages/en/settings/externalServices.json"
import mcp from "@/i18n/messages/en/mcp.json"
import type { ServiceProviderView, ServiceView } from "@/lib/external-services/service-view"
import { renderPage } from "./openapi/test-support"
import { PluginServiceDetail } from "./plugin-service-detail"

const CONNECTION = {
  id: "c",
  accountLabel: "Figma Desktop",
  status: "connected",
  enabledSurfaces: ["chat", "workflow"],
  providerRef: { kind: "mcp", serverId: "srv-1" },
} as unknown as NonNullable<ServiceProviderView["connection"]>
const provider = (overrides: Partial<ServiceProviderView> = {}): ServiceProviderView => ({
  providerId: "desktop",
  kind: "mcp",
  availability: "supported",
  surfaces: ["chat"],
  priority: 90,
  connection: null,
  state: "not-connected",
  action: { kind: "none" },
  ...overrides,
})

const on = { onToggleProvider: jest.fn(), onTestProvider: jest.fn(), onProvision: jest.fn() }
const show = (...providers: ServiceProviderView[]) =>
  renderPage(
    <PluginServiceDetail
      entry={{
        id: "service:figma:figma",
        kind: "service",
        group: "services",
        name: "Figma",
        detail: "MCP server",
        tone: "idle",
        status: "Not set up",
        service: {
          key: "figma:figma",
          pluginId: "figma",
          serviceId: "figma",
          label: "Figma",
          description: "Design context.",
          icon: "🎨",
          skillIds: ["figma-use"],
          providers,
          connected: false,
          awaitingReview: false,
        } satisfies ServiceView,
      }}
      {...on}
    />
  )
const row = (id = "desktop") => screen.getByTestId(`external-service-provider-figma-${id}`)
const toggle = () => screen.queryByTestId("external-service-provider-figma-desktop-toggle")

beforeEach(() => jest.clearAllMocks())

it("uses the plugin's own translation of the description when it has one", () => {
  mockTranslate.mockReturnValueOnce("请在同一台电脑上启用本地 MCP 服务器。")
  show(provider())
  expect(mockTranslate).toHaveBeenCalledWith("service.figma.description")
  expect(screen.getByText("请在同一台电脑上启用本地 MCP 服务器。")).toBeInTheDocument()
  expect(screen.queryByText("Design context.")).not.toBeInTheDocument()
})

it("lists the methods of one service with their own state", () => {
  show(
    provider({ providerId: "remote", action: { kind: "blocked-upstream" } }),
    provider({ connection: CONNECTION, state: "connected", availability: "preview" })
  )
  expect(screen.getByTestId("external-service-figma")).toHaveTextContent("Design context.")
  expect(row("remote")).toHaveTextContent(en.availability["vendor-pending"])
  expect(row()).toHaveAttribute("data-state", "connected")
  expect(row()).toHaveTextContent("Figma Desktop")
  expect(row()).toHaveTextContent(/MCP server · Preview · On in .*Chat.*Workflow/)
  // Nothing is on that was never connected.
  expect(row("remote")).not.toHaveTextContent("On in")
})

it("leads a server that waits for the person to its review", () => {
  show(
    provider({
      state: "pending",
      action: { kind: "review", serverId: "srv-1" },
      connection: CONNECTION,
      mcp: { gateway: "local", state: "review" },
    })
  )
  const link = screen.getByRole("link", { name: "Review and enable" })
  expect(link).toHaveAttribute("href", "/settings?section=mcp&server=srv-1")
  expect(row()).toHaveTextContent(en.services.reviewHint)
  expect(row()).toHaveTextContent("Pending review")
})

it("sets a deleted server up again instead of linking to nothing", () => {
  show(
    provider({
      state: "pending",
      action: { kind: "provision" },
      connection: CONNECTION,
      mcp: { gateway: "local", state: "missing" },
    })
  )
  expect(screen.getByText(en.services.provisionHint)).toBeInTheDocument()
  expect(screen.queryByRole("link")).not.toBeInTheDocument()
  expect(toggle()).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Set up" }))
  expect(on.onProvision).toHaveBeenCalledTimes(1)
})

it("offers nothing for a method its vendor has not admitted", () => {
  show(
    provider({
      availability: "vendor-pending",
      state: "blocked",
      action: { kind: "blocked-upstream" },
      connection: CONNECTION,
      mcp: { gateway: "missing", state: "blocked" },
    })
  )
  expect(screen.getByText(en.services.blockedUpstreamHint)).toBeInTheDocument()
  expect(toggle()).not.toBeInTheDocument()
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
  expect(screen.queryByRole("link")).not.toBeInTheDocument()
})

it("says that a pause reaches into other apps", () => {
  show(provider({ state: "suspended", action: { kind: "resume" }, connection: CONNECTION }))
  expect(screen.getByText(en.services.pausedHint)).toBeInTheDocument()
  expect(toggle()).not.toBeChecked()
})

it("names the reason when a check never reached the server", () => {
  show(
    provider({
      state: "degraded",
      mcp: { gateway: "local", state: "failed", refusal: "identity-refused", testKey: "k" },
    })
  )
  expect(screen.getByRole("status")).toHaveTextContent(mcp.hold.reason["identity-refused"])
})

it("tests on request and says what was found", () => {
  const target = provider({
    state: "pending",
    action: { kind: "manage", serverId: "srv-1" },
    connection: CONNECTION,
    mcp: { gateway: "local", state: "untested", testKey: "k" },
  })
  const view = show(target)
  expect(row()).toHaveTextContent("Not tested")
  fireEvent.click(screen.getByRole("button", { name: "Test connection" }))
  expect(on.onTestProvider).toHaveBeenCalledWith(target)
  view.unmount()

  show({ ...target, state: "connected", mcp: { ...target.mcp!, state: "verified", count: 3 } })
  expect(screen.getByRole("status")).toHaveTextContent("Discovered 3 capabilities")
  expect(screen.getByRole("link", { name: "Manage server" })).toBeInTheDocument()
})

it("does not test twice at once", () => {
  show(provider({ mcp: { gateway: "local", state: "checking", testKey: "k" } }))
  expect(screen.getByRole("button", { name: "Test connection" })).toBeDisabled()
})

it("hands the switched method back, and has no switch before there is a connection", () => {
  const target = provider({
    state: "connected",
    action: { kind: "manage", serverId: "s" },
    connection: CONNECTION,
  })
  const view = show(target)
  expect(toggle()).toBeChecked()
  fireEvent.click(screen.getByRole("switch", { name: "Use Figma Desktop" }))
  expect(on.onToggleProvider).toHaveBeenCalledWith(target)
  view.unmount()
  show(provider())
  expect(toggle()).not.toBeInTheDocument()
})

it.each([
  ["an account its provider disabled", { providerRef: { kind: "integration", accountId: "x" } }],
  ["a service whose plugin is off", { suspendedBy: "plugin" }],
])("cannot switch on %s", (_name, held) => {
  show(
    provider({
      state: "suspended",
      action: { kind: "resume" },
      connection: { ...CONNECTION, status: "suspended", ...held } as typeof CONNECTION,
    })
  )
  expect(toggle()).toBeDisabled()
})
