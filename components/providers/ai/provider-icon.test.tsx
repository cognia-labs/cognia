import { act, render, screen } from "@testing-library/react"

import { ProviderIcon } from "./provider-icon"
import { getProviderIconPath } from "@cognia/provider-types/provider-icons"
import {
  registerPluginSubscriptionProvider,
  unregisterSubscriptionProvidersByPlugin,
} from "@/lib/subscription/core/provider-registry"

describe("ProviderIcon", () => {
  it.each(["openai", "qwen", "opencode-go", "zhipu"])(
    "renders the same local resource as Provider metadata for %s",
    (id) => {
      render(<ProviderIcon providerId={id} label={id} decorative={false} />)
      expect(screen.getByRole("img", { name: id })).toHaveAttribute("src", getProviderIconPath(id))
    }
  )
  it("uses a subscription plugin's declared brand without deriving it from its namespace", () => {
    const id = registerPluginSubscriptionProvider(
      {
        id: "plan",
        name: "Kimi Code",
        billingMode: "subscription",
        brandId: "kimi",
        baseUrl: "https://api.kimi.com/coding/v1",
        protocol: "openai",
        models: ["kimi-for-coding"],
      },
      "brand-test"
    )
    try {
      render(<ProviderIcon providerId={id} label="Kimi Code" decorative={false} />)
      expect(screen.getByRole("img", { name: "Kimi Code" })).toHaveAttribute(
        "src",
        "/icons/lobe/kimi-color.svg"
      )
    } finally {
      unregisterSubscriptionProvidersByPlugin("brand-test")
    }
  })
  it("renders a branded provider asset when one is available", () => {
    render(<ProviderIcon providerId="openai" label="OpenAI" decorative={false} />)

    expect(screen.getByRole("img", { name: "OpenAI" })).toHaveAttribute(
      "src",
      "/icons/lobe/openai.svg"
    )
  })

  it("keeps the monogram fallback for custom providers", () => {
    render(<ProviderIcon providerId="private-gateway" decorative={false} />)

    expect(screen.getByRole("img", { name: "private-gateway" })).toHaveTextContent("P")
  })

  it("renders a plugin-owned icon from the runtime brand registry before falling back to brandId and updates reactively", () => {
    const id = "acme-plugin:pro-plan"
    render(<ProviderIcon providerId={id} label="Acme Pro" decorative={false} />)
    expect(screen.getByRole("img", { name: "Acme Pro" })).toHaveTextContent("A")

    act(() => {
      registerPluginSubscriptionProvider(
        {
          id: "pro-plan",
          name: "Acme Pro",
          billingMode: "subscription",
          brandId: "kimi",
          icon: "assets/acme.svg",
          baseUrl: "https://api.acme.example/v1",
          protocol: "openai",
          models: ["acme-1"],
        },
        "acme-plugin",
        { installRoot: "builtin://acme-plugin" }
      )
    })

    try {
      expect(screen.getByRole("img", { name: "Acme Pro" })).toHaveAttribute(
        "src",
        "/_cognia/plugin-icons/acme-plugin/assets/acme.svg"
      )
    } finally {
      act(() => {
        unregisterSubscriptionProvidersByPlugin("acme-plugin")
      })
    }
    expect(screen.getByRole("img", { name: "Acme Pro" })).toHaveTextContent("A")
  })
})
