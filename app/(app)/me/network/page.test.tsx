/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

import MobileNetworkPage from "./page"
import { useCompanionConfig } from "@/hooks/companion/use-companion-config"
import { getStatus, subscribe } from "@/lib/capacitor/network"
import { useConnectionState } from "@/hooks/companion/use-connection-state"
import { fetchIpInfo } from "@/lib/network/ip-info"
import { NETWORK_PROXY_APPLIED_EVENT } from "@/lib/network/proxy-events"
import { proxyFetch } from "@/lib/network/proxy-fetch"

jest.mock("@/hooks/companion/use-companion-config")
jest.mock("@/lib/capacitor/network", () => ({
  getStatus: jest.fn(),
  subscribe: jest.fn(),
}))
jest.mock("@/lib/network/ip-info", () => ({
  fetchIpInfo: jest.fn(),
  onIpInfoReset: jest.fn(() => () => {}),
}))
jest.mock("@/hooks/companion/use-connection-state", () => ({ useConnectionState: jest.fn() }))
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
  ;(useConnectionState as jest.Mock).mockReturnValue("connected")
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

  it("keeps an offline desktop apart from a relay that answers (D05)", async () => {
    ;(useConnectionState as jest.Mock).mockReturnValue("offline")
    render(<MobileNetworkPage />)
    await waitFor(() => expect(screen.getByTestId("network-type")).toHaveTextContent("Wi-Fi"))
    fireEvent.click(screen.getByTestId("network-relay-probe-btn"))
    await waitFor(() => expect(screen.getByTestId("network-relay-rtt")).toBeInTheDocument())
    expect(screen.getByTestId("network-host")).toHaveTextContent("Offline")
    expect(screen.getByTestId("network-status")).toHaveTextContent("Online")
  })

  it("claims nothing about a desktop that is not paired", async () => {
    mockPaired(false)
    render(<MobileNetworkPage />)
    await waitFor(() => expect(screen.getByTestId("network-type")).toHaveTextContent("Wi-Fi"))
    expect(screen.queryByTestId("network-host")).toBeNull()
  })

  it("marks a relay measurement as old once the network has changed (D05)", async () => {
    render(<MobileNetworkPage />)
    fireEvent.click(screen.getByTestId("network-relay-probe-btn"))
    await waitFor(() =>
      expect(screen.getByTestId("network-relay-sampled-at")).toHaveTextContent(/^Measured at \S+$/)
    )
    const chip = screen.getByTestId("network-quality-chip")
    await waitFor(() => expect(chip).toHaveAttribute("data-reachability", "online-verified"))
    expect(chip).toHaveTextContent("ms")

    act(() => {
      window.dispatchEvent(new Event(NETWORK_PROXY_APPLIED_EVENT))
    })
    expect(screen.getByTestId("network-relay-sampled-at")).toHaveTextContent(
      "before the network changed"
    )
    await waitFor(() => expect(chip).toHaveAttribute("data-reachability", "unknown"))
    expect(chip).not.toHaveTextContent("ms")
  })

  it("drops a probe the network changed under", async () => {
    let answer: (response: unknown) => void = () => {}
    ;(proxyFetch as jest.Mock).mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    render(<MobileNetworkPage />)
    fireEvent.click(screen.getByTestId("network-relay-probe-btn"))
    expect(screen.getByTestId("network-relay-probe-btn")).toBeDisabled()

    act(() => {
      window.dispatchEvent(new Event(NETWORK_PROXY_APPLIED_EVENT))
    })
    expect((proxyFetch as jest.Mock).mock.calls[0][1].signal.aborted).toBe(true)
    expect(screen.getByTestId("network-relay-probe-btn")).toBeEnabled()
    await act(async () => answer({ ok: true, status: 200 }))
    expect(screen.queryByTestId("network-relay-rtt")).toBeNull()
  })
})
