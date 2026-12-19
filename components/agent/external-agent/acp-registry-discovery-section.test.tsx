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
      kind: "managed",
      runtimeId: "registry:muse-code",
      agent: {
        id: "muse-code",
        name: "Muse Code",
        version: "1.5.1",
        description: "Meta's coding agent over native ACP.",
        website: "https://dev.meta.ai/docs/muse-code",
        distribution: {},
      },
      distribution: {
        provider: "binary",
        version: "1.5.1",
        args: ["acp"],
        artifacts: [
          {
            platformKey: "darwin-aarch64",
            url: "https://example.test/muse.tar.gz",
            integrity: { sha256: "a".repeat(64) },
            archive: "tar.gz",
            entrypoint: "muse",
          },
        ],
      },
    },
    {
      kind: "user-managed",
      runtimeId: "registry:minimax-code",
      reason: "no-approved-lock",
      detail: "minimax-code distributes via npx",
      docsUrl: "https://agent.minimax.io",
      agent: {
        id: "minimax-code",
        name: "MiniMax Code",
        version: "0.8.9",
        description: "MiniMax AI coding agent with ACP support.",
        website: "https://agent.minimax.io",
        distribution: { npx: { package: "@minimax-ai/code-acp@0.8.9", args: ["acp"] } },
      },
    },
    {
      kind: "user-managed",
      runtimeId: "registry:unmapped-agent",
      reason: "no-distribution-for-platform",
      detail: "No binary for this platform",
      docsUrl: "https://example.test/unmapped",
      agent: {
        id: "unmapped-agent",
        name: "Unmapped Agent",
        version: "0.1.0",
        description: "External registry entry with no built-in preset.",
        website: "https://example.test/unmapped",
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

  it("loads, classifies, filters, and hands matched presets back to the existing editor", async () => {
    const discover = jest.fn(async () => SAMPLE_RESULT)
    const onConfigurePreset = jest.fn()
    renderPanel({ discover, onConfigurePreset })

    fireEvent.click(screen.getByTestId("acp-registry-discover-button"))

    await waitFor(() => expect(screen.getByTestId("acp-registry-list")).toBeInTheDocument())
    expect(screen.getByTestId("acp-registry-row-muse-code")).toBeInTheDocument()
    expect(screen.getByTestId("acp-registry-row-minimax-code")).toBeInTheDocument()
    expect(screen.getByTestId("acp-registry-row-unmapped-agent")).toBeInTheDocument()
    expect(screen.queryByTestId("acp-registry-configure-unmapped-agent")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("acp-registry-configure-muse-code"))
    expect(onConfigurePreset).toHaveBeenCalledWith("muse")

    fireEvent.change(screen.getByTestId("acp-registry-search"), { target: { value: "minimax" } })
    expect(screen.getByTestId("acp-registry-row-minimax-code")).toBeInTheDocument()
    expect(screen.queryByTestId("acp-registry-row-muse-code")).not.toBeInTheDocument()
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
