/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react"

import MobileNetworkPage from "./page"
import { useCompanionConfig } from "@/hooks/companion/use-companion-config"
import { getStatus, subscribe } from "@/lib/capacitor/network"
import { fetchIpInfo } from "@/lib/network/ip-info"
import { proxyFetch } from "@/lib/network/proxy-fetch"

jest.mock("@/hooks/companion/use-companion-config")
jest.mock("@/lib/capacitor/network", () => ({
  getStatus: jest.fn(),
  subscribe: jest.fn(),
}))
jest.mock("@/lib/network/ip-info", () => ({
  fetchIpInfo: jest.fn(),
}))
jest.mock("@/lib/network/proxy-fetch", () => ({
  proxyFetch: jest.fn(),
}))
jest.mock("@/lib/tauri/clipboard", () => ({
  writeClipboardText: jest.fn().mockResolvedValue(undefined),
}))

const mockPaired = (paired: boolean) =>
  (useCompanionConfig as jest.Mock).mockReturnValue({
    config: null,
    paired,
    shortDeviceId: null,
    loading: false,
    reload: jest.fn(),
  })

beforeEach(() => {
  jest.clearAllMocks()
  mockPaired(true)
  ;(getStatus as jest.Mock).mockResolvedValue({
    kind: "ok",
    status: { connected: true, connectionType: "wifi" },
  })
  ;(subscribe as jest.Mock).mockResolvedValue(() => {})
  ;(fetchIpInfo as jest.Mock).mockResolvedValue({
    ok: true,
    info: { ip: "203.0.113.42", country: "JP" },
  })
  ;(proxyFetch as jest.Mock).mockResolvedValue({ ok: true, status: 200 })
})

describe("MobileNetworkPage", () => {
  it("keeps local device connectivity & relay probe accessible even when unpaired (N7)", async () => {
    mockPaired(false)
    render(<MobileNetworkPage />)
    expect(screen.getByTestId("me-section-network-connectivity")).toBeInTheDocument()
    expect(screen.getByTestId("me-section-network-probe")).toBeInTheDocument()
    expect(screen.getByTestId("network-quality-chip")).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId("network-type")).toHaveTextContent("Wi-Fi"))
    // Host-mirrored rendezvous details stay hidden behind the pairing prompt.
    expect(screen.queryByTestId("rendezvous-signaling")).toBeNull()
    expect(screen.getByTestId("paired-only-placeholder")).toBeInTheDocument()
  })

  it("treats HTTP 503 from the relay probe as unreachable rather than healthy", async () => {
    ;(proxyFetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 503 })
    render(<MobileNetworkPage />)
    await waitFor(() => expect(screen.getByTestId("network-type")).toHaveTextContent("Wi-Fi"))
    fireEvent.click(screen.getByTestId("network-relay-probe-btn"))
    await waitFor(() => expect(screen.getByTestId("network-relay-failed")).toBeInTheDocument())
    expect(screen.queryByTestId("network-relay-rtt")).toBeNull()
  })

  it("renders live connectivity, redacted egress IP, and relay RTT probe when paired", async () => {
    render(<MobileNetworkPage />)
    expect(screen.getByTestId("me-section-network-connectivity")).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId("network-type")).toHaveTextContent("Wi-Fi"))
    expect(screen.getByText("Online")).toBeInTheDocument()
    await waitFor(() =>
      expect(screen.getByTestId("network-egress")).toHaveTextContent("203.0.xxx.xxx (JP)")
    )

    fireEvent.click(screen.getByTestId("network-relay-probe-btn"))
    await waitFor(() => expect(screen.getByTestId("network-relay-rtt")).toBeInTheDocument())
  })

  it("surfaces the manage-on-desktop guidance and no proxy editor", async () => {
    render(<MobileNetworkPage />)
    await waitFor(() => expect(screen.getByTestId("network-type")).toHaveTextContent("Wi-Fi"))
    expect(screen.getByTestId("network-manage-note")).toBeInTheDocument()
    expect(screen.getByTestId("me-section-network-proxy")).toBeInTheDocument()
    expect(screen.queryByRole("textbox")).toBeNull()
  })

  it("shows the direct-connection read-out when paired", async () => {
    render(<MobileNetworkPage />)
    await waitFor(() => expect(screen.getByTestId("network-type")).toHaveTextContent("Wi-Fi"))
    expect(screen.getByTestId("rendezvous-signaling")).toBeInTheDocument()
    expect(screen.getByTestId("rendezvous-stun")).toBeInTheDocument()
    expect(screen.getByTestId("rendezvous-turn")).toBeInTheDocument()
  })
})
