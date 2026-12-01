/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"

import { useRemoteHostStore, type RemoteHost } from "@/stores/remote-host/remote-host-store"

import { RemoteHostsPanel } from "./remote-hosts-panel"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values?.count !== undefined
      ? `${key}:${String(values.count)}`
      : values?.label !== undefined
        ? `${key}:${String(values.label)}`
        : key,
}))
jest.mock("@/components/settings/connectivity/github-runner-panel", () => ({
  GitHubRunnerPanel: () => <div data-testid="github-runner-panel" />,
}))
jest.mock("@/components/devices/device-console-link", () => ({
  DeviceConsoleLink: ({ deviceRef }: { deviceRef?: string }) => (
    <div data-testid="device-console-link-hosts" data-ref={deviceRef ?? ""} />
  ),
}))
jest.mock("@/lib/devices/build-device-rows", () => ({
  remoteHostRef: (h: { id: string }) => `ref:${h.id}`,
}))

const initialStore = useRemoteHostStore.getState()

function host(id: string, label: string): RemoteHost {
  return {
    id,
    label,
    connectionState: "ready",
    credentialRef: `ref:${id}`,
    addedAt: 1,
    config: { baseUrl: `https://${id}:27890` },
  } as RemoteHost
}

beforeEach(() => {
  useRemoteHostStore.setState({ ...initialStore, hosts: [], activeHostId: null }, true)
})

afterAll(() => useRemoteHostStore.setState(initialStore, true))

describe("RemoteHostsPanel (D3.4 consolidated onto /devices)", () => {
  it("shows local summary, links directly to /devices, and keeps GitHubRunnerPanel", () => {
    render(<RemoteHostsPanel />)
    expect(screen.getByTestId("remote-hosts-count")).toHaveTextContent("count:0")
    expect(screen.getByTestId("remote-hosts-summary")).toHaveTextContent("localSummary")
    expect(screen.getByTestId("remote-hosts-open-devices")).toHaveAttribute("href", "/devices")
    expect(screen.getByTestId("github-runner-panel")).toBeInTheDocument()
  })

  it("summarizes registered hosts and deep-links to the active host on /devices", () => {
    useRemoteHostStore.setState(
      {
        ...initialStore,
        hosts: [host("h1", "Studio Mac"), host("h2", "Linux Box")],
        activeHostId: "h1",
      },
      true
    )
    render(<RemoteHostsPanel />)
    expect(screen.getByTestId("remote-hosts-count")).toHaveTextContent("count:2")
    expect(screen.getByTestId("remote-hosts-summary")).toHaveTextContent("activeSummary:Studio Mac")
    expect(screen.getByTestId("remote-hosts-open-devices")).toHaveAttribute(
      "href",
      "/devices?device=ref%3Ah1"
    )
    expect(screen.getByTestId("device-console-link-hosts")).toHaveAttribute("data-ref", "ref:h1")
  })
})
