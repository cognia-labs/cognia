import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params ? `${key}:${JSON.stringify(params)}` : key,
}))

const mockTranslate = jest.fn((key: string) => key)
jest.mock("@/lib/plugin/api/use-plugin-translations", () => ({
  usePluginTranslations: () => mockTranslate,
}))

import { ServiceCard } from "./service-card"
import type { ServiceProviderView, ServiceView } from "@/lib/external-services/service-view"

function provider(overrides: Partial<ServiceProviderView> = {}): ServiceProviderView {
  return {
    providerId: "desktop",
    kind: "mcp",
    availability: "supported",
    surfaces: ["chat"],
    priority: 90,
    connection: null,
    state: "not-connected",
    action: { kind: "none" },
    ...overrides,
  }
}

function service(overrides: Partial<ServiceView> = {}): ServiceView {
  return {
    key: "figma-external-service:figma",
    pluginId: "figma-external-service",
    serviceId: "figma",
    label: "Figma",
    description: "Design context.",
    icon: "🎨",
    skillIds: ["figma-use"],
    providers: [provider()],
    connected: false,
    awaitingReview: false,
    ...overrides,
  }
}

function renderCard(view: ServiceView, onToggleProvider = jest.fn()) {
  render(<ServiceCard service={view} onToggleProvider={onToggleProvider} />)
  return { onToggleProvider }
}

describe("ServiceCard", () => {
  it("uses the plugin’s localized service description when registered", () => {
    mockTranslate.mockReturnValueOnce("请在同一台电脑上启用本地 MCP 服务器。")
    renderCard(service())
    expect(mockTranslate).toHaveBeenCalledWith("service.figma.description")
    expect(screen.getByText("请在同一台电脑上启用本地 MCP 服务器。")).toBeVisible()
    expect(screen.queryByText("Design context.")).not.toBeInTheDocument()
  })

  it("renders one card per service with its providers nested inside", () => {
    renderCard(
      service({
        providers: [
          provider({ providerId: "remote", action: { kind: "blocked-upstream" } }),
          provider({ providerId: "desktop" }),
        ],
      })
    )
    expect(screen.getByTestId("external-service-figma")).toBeInTheDocument()
    expect(screen.getByTestId("external-service-provider-figma-remote")).toBeInTheDocument()
    expect(screen.getByTestId("external-service-provider-figma-desktop")).toBeInTheDocument()
  })

  it("leads a pending managed server to its review in the MCP section", () => {
    // The dead end this fixes: the row said "pending" and offered only Pause.
    renderCard(
      service({
        awaitingReview: true,
        providers: [
          provider({
            state: "pending",
            action: { kind: "review", serverId: "srv-1" },
            connection: { enabledSurfaces: ["chat"] } as ServiceProviderView["connection"],
          }),
        ],
      })
    )
    // `asChild` collapses the Button into the anchor, so the testid IS the link.
    const link = screen.getByTestId("external-service-provider-figma-desktop-primary")
    expect(link).toHaveTextContent("services.action.review")
    expect(link).toHaveAttribute("href", "/settings?section=mcp&server=srv-1")
  })

  it("sets a deleted managed server up again instead of linking to nothing", async () => {
    const onProvision = jest.fn()
    render(
      <ServiceCard
        service={service({
          providers: [
            provider({
              state: "pending",
              action: { kind: "provision" },
              connection: { enabledSurfaces: ["chat"] } as ServiceProviderView["connection"],
              mcp: { gateway: "local", state: "missing" },
            }),
          ],
        })}
        onToggleProvider={jest.fn()}
        onProvision={onProvision}
      />
    )
    expect(screen.getByText("services.provisionHint")).toBeVisible()
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "actions.pause" })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "services.action.provision" }))
    expect(onProvision).toHaveBeenCalledTimes(1)
  })

  it("says that a pause reaches into other apps", () => {
    renderCard(
      service({ providers: [provider({ state: "suspended", action: { kind: "resume" } })] })
    )
    expect(screen.getByText("services.pausedHint")).toBeVisible()
  })

  it("names the reason when a check never reached the server", () => {
    renderCard(
      service({
        providers: [
          provider({
            state: "degraded",
            mcp: { gateway: "local", state: "failed", refusal: "identity-refused", testKey: "k" },
          }),
        ],
      })
    )
    expect(screen.getByRole("status")).toHaveTextContent("identity-refused")
  })

  it("explains what pending is waiting for", () => {
    renderCard(
      service({
        providers: [provider({ state: "pending", action: { kind: "review", serverId: "s" } })],
      })
    )
    expect(screen.getByTestId("external-service-provider-figma-desktop")).toHaveTextContent(
      "services.reviewHint"
    )
  })

  it("disables the action and names the vendor when upstream is the blocker", () => {
    renderCard(
      service({
        providers: [provider({ providerId: "remote", action: { kind: "blocked-upstream" } })],
      })
    )
    const button = screen.getByTestId("external-service-provider-figma-remote-primary")
    expect(button).toBeDisabled()
    expect(button).toHaveTextContent("services.action.blockedUpstream")
  })

  it("cannot test or change a pending vendor's provisioned row", () => {
    renderCard(
      service({
        providers: [
          provider({
            providerId: "remote",
            availability: "vendor-pending",
            action: { kind: "blocked-upstream" },
            connection: { enabledSurfaces: ["chat"] } as ServiceProviderView["connection"],
            mcp: { gateway: "missing", state: "blocked" },
          }),
        ],
      })
    )
    expect(screen.getByText("services.gateway.missing")).toBeVisible()
    expect(screen.queryByRole("button", { name: "actions.pause" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "services.action.test" })).not.toBeInTheDocument()
  })

  it("renders no primary button when there is genuinely nothing to do", () => {
    renderCard(service({ providers: [provider({ action: { kind: "none" } })] }))
    expect(
      screen.queryByTestId("external-service-provider-figma-desktop-primary")
    ).not.toBeInTheDocument()
  })

  it("shows the toggle only for a provisioned connection", () => {
    renderCard(service({ providers: [provider()] }))
    expect(
      screen.queryByTestId("external-service-provider-figma-desktop-toggle")
    ).not.toBeInTheDocument()
  })

  it("does not offer to resume a disabled integration account", () => {
    const target = provider({
      state: "suspended",
      action: { kind: "resume" },
      connection: {
        enabledSurfaces: ["chat"],
        status: "suspended",
        providerRef: { kind: "integration", accountId: "disabled" },
      } as ServiceProviderView["connection"],
    })
    renderCard(service({ providers: [target] }))
    expect(screen.getByRole("button", { name: "actions.resume" })).toBeDisabled()
  })

  it("does not offer to resume while its owning plugin is suspended", async () => {
    const target = provider({
      state: "suspended",
      action: { kind: "resume" },
      connection: {
        enabledSurfaces: ["chat"],
        status: "suspended",
        suspendedBy: "plugin",
      } as ServiceProviderView["connection"],
    })
    const { onToggleProvider } = renderCard(service({ providers: [target] }))
    const button = screen.getByRole("button", { name: "actions.resume" })
    expect(button).toBeDisabled()
    await userEvent.click(button)
    expect(onToggleProvider).not.toHaveBeenCalled()
  })

  it("hands the toggled provider back to the caller", async () => {
    const target = provider({
      state: "connected",
      action: { kind: "manage", serverId: "s" },
      connection: { enabledSurfaces: ["chat"] } as ServiceProviderView["connection"],
    })
    const { onToggleProvider } = renderCard(service({ providers: [target] }))
    await userEvent.click(screen.getByTestId("external-service-provider-figma-desktop-toggle"))
    expect(onToggleProvider).toHaveBeenCalledWith(target)
  })

  it("badges the service as connected when any provider is", () => {
    renderCard(service({ connected: true }))
    expect(screen.getByTestId("external-service-figma-connected")).toBeInTheDocument()
    expect(screen.queryByTestId("external-service-figma-review")).not.toBeInTheDocument()
  })

  it("badges a review as pending when nothing is connected yet", () => {
    renderCard(service({ awaitingReview: true }))
    expect(screen.getByTestId("external-service-figma-review")).toBeInTheDocument()
  })

  it("exposes state and action for styling and assertions", () => {
    renderCard(
      service({
        providers: [provider({ state: "suspended", action: { kind: "resume" } })],
      })
    )
    const row = screen.getByTestId("external-service-provider-figma-desktop")
    expect(row).toHaveAttribute("data-state", "suspended")
    expect(row).toHaveAttribute("data-action", "resume")
  })
})
