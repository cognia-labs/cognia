/** @jest-environment jsdom */
import { render, screen, waitFor } from "@testing-library/react"
import { CredentialInventoryCard } from "./credential-inventory-card"
import { loadCredentialInventory } from "@/lib/credentials/inventory"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

jest.mock("@/lib/credentials/inventory", () => ({
  loadCredentialInventory: jest.fn(),
}))

describe("<CredentialInventoryCard /> (F8)", () => {
  it("renders read-only credential entries with status badges and management links", async () => {
    jest.mocked(loadCredentialInventory).mockResolvedValue([
      {
        id: "local-providers",
        category: "provider",
        label: "openai, anthropic",
        holder: "local-secret-store",
        targetScope: "active-account",
        status: "configured",
        count: 2,
        updatedAt: Date.UTC(2026, 11, 1, 12, 0, 0),
        manageHref: "/settings?section=ai-connections",
      },
      {
        id: "turn-relay",
        category: "turn",
        label: "cloudflare-calls",
        holder: "local-keyring",
        targetScope: "webrtc-companion",
        status: "expired",
        count: 1,
        expiresAt: Date.UTC(2026, 11, 2, 8, 30, 0),
        manageHref: "/settings?section=connectivity",
      },
    ])

    render(<CredentialInventoryCard />)
    await waitFor(() =>
      expect(screen.getByTestId("credential-inventory-item-provider")).toBeInTheDocument()
    )
    expect(loadCredentialInventory).toHaveBeenCalledWith({
      listBrowserPasswords: expect.any(Function),
    })
    expect(screen.getByTestId("credential-inventory-item-turn")).toHaveTextContent(
      "credentialInventory.status.expired"
    )
    expect(screen.getByTestId("credential-inventory-time-provider")).toHaveTextContent(
      "credentialInventory.updatedAt"
    )
    expect(screen.getByTestId("credential-inventory-time-turn")).toHaveTextContent(
      "credentialInventory.expiredAt"
    )
    const links = screen.getAllByRole("link", { name: "credentialInventory.manage" })
    expect(links[0]).toHaveAttribute("href", "/settings?section=ai-connections")
    expect(links[1]).toHaveAttribute("href", "/settings?section=connectivity")
  })

  it("renders empty state when no credentials are configured", async () => {
    jest.mocked(loadCredentialInventory).mockResolvedValue([])
    render(<CredentialInventoryCard />)
    expect(await screen.findByText("credentialInventory.empty")).toBeInTheDocument()
  })
})
