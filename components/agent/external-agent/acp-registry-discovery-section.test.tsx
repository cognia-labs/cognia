import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import enExternalAgent from "@/i18n/messages/en/externalAgent.json"
import type { RegistryDiscoveryResult } from "@/lib/ai/agent/external/lifecycle/registry-discovery"
import { AcpRegistryDiscoverySection } from "./acp-registry-discovery-section"

function renderPanel(props: Parameters<typeof AcpRegistryDiscoverySection>[0] = {}) {
  return render(
    <NextIntlClientProvider locale="en" messages={{ externalAgent: enExternalAgent }}>
      <AcpRegistryDiscoverySection {...props} />
    </NextIntlClientProvider>
  )
}

const SAMPLE_RESULT: RegistryDiscoveryResult = {
  sourceUrl: "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json",
  registryVersion: "1.0.0",
  entries: [
    {
      presetId: "muse",
      hasRelease: true,
      docsUrl: "https://dev.meta.ai/docs/muse-code",
      agent: {
        id: "muse-code",
        name: "Muse Code",
        version: "1.5.1",
        description: "Meta's coding agent over native ACP.",
        distribution: {},
      },
    },
    {
      presetId: "minimax-code",
      hasRelease: null,
      docsUrl: "https://agent.minimax.io",
      agent: {
        id: "minimax-code",
        name: "MiniMax Code",
        version: "0.8.9",
        description: "MiniMax AI coding agent with ACP support.",
        distribution: { npx: { package: "@minimax-ai/code-acp@0.8.9", args: ["acp"] } },
      },
    },
    {
      presetId: null,
      hasRelease: false,
      docsUrl: "https://example.test/unmapped",
      agent: {
        id: "unmapped-agent",
        name: "Unmapped Agent",
        version: "0.1.0",
        description: "External registry entry with no built-in preset.",
        distribution: {},
      },
    },
  ],
}

describe("AcpRegistryDiscoverySection", () => {
  it("stays idle without fetching until the user clicks discover", () => {
    const discover = jest.fn(async () => SAMPLE_RESULT)
    renderPanel({ discover })
    expect(discover).not.toHaveBeenCalled()
    expect(screen.getByTestId("acp-registry-idle")).toBeInTheDocument()
  })

  it("loads, filters, and hands matched presets back to the existing editor", async () => {
    const discover = jest.fn(async () => SAMPLE_RESULT)
    const onConfigurePreset = jest.fn()
    renderPanel({ discover, onConfigurePreset })

    fireEvent.click(screen.getByTestId("acp-registry-discover-button"))

    await waitFor(() => expect(screen.getByTestId("acp-registry-list")).toBeInTheDocument())
    expect(screen.getByTestId("acp-registry-row-muse-code")).toBeInTheDocument()
    expect(screen.getByTestId("acp-registry-row-minimax-code")).toBeInTheDocument()
    expect(screen.getByTestId("acp-registry-row-unmapped-agent")).toBeInTheDocument()
    expect(screen.queryByTestId("acp-registry-configure-unmapped-agent")).not.toBeInTheDocument()

    expect(screen.getByTestId("acp-registry-summary")).toHaveTextContent(
      "3 agents, 2 with a built-in preset"
    )

    fireEvent.click(screen.getByTestId("acp-registry-configure-muse-code"))
    expect(onConfigurePreset).toHaveBeenCalledWith("muse")

    fireEvent.change(screen.getByTestId("acp-registry-search"), { target: { value: "minimax" } })
    expect(screen.getByTestId("acp-registry-row-minimax-code")).toBeInTheDocument()
    expect(screen.queryByTestId("acp-registry-row-muse-code")).not.toBeInTheDocument()
  })

  it("says so only where the registry has nothing for this computer", async () => {
    renderPanel({ discover: async () => SAMPLE_RESULT })
    fireEvent.click(screen.getByTestId("acp-registry-discover-button"))

    const note = await screen.findAllByText(enExternalAgent.registry.noRelease)
    expect(note).toHaveLength(1)
    expect(screen.getByTestId("acp-registry-row-unmapped-agent")).toContainElement(note[0])
    // Cognia installs nothing from here, so no entry may look installable.
    expect(screen.getByTestId("acp-registry-list")).not.toHaveTextContent(/archive|managed/i)
  })

  it("surfaces network failures honestly instead of showing an empty registry", async () => {
    const discover = jest.fn(async () => {
      throw new Error("ACP Registry unreachable")
    })
    renderPanel({ discover })

    fireEvent.click(screen.getByTestId("acp-registry-discover-button"))

    await waitFor(() =>
      expect(screen.getByTestId("acp-registry-error")).toHaveTextContent("ACP Registry unreachable")
    )
    expect(screen.queryByTestId("acp-registry-list")).not.toBeInTheDocument()
  })
})
