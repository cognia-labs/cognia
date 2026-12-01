import {
  buildDevTunnelPortUrl,
  clearHostTunnelRoute,
  getHostTunnelRoute,
  isDevTunnelUrl,
  setHostTunnelRoute,
} from "./devtunnel-route"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

const mockCall = jest.fn()
const mockDestroy = jest.fn()

beforeEach(() => {
  jest.clearAllMocks()
  useRemoteHostStore.setState({
    activeHostId: null,
    hosts: [
      {
        id: "host-dev",
        label: "Linux Dev Box",
        config: {
          baseUrl: "https://10.0.0.8:27890",
          serverVersion: "1.0.0",
          deviceId: "dev-1",
          deviceKeyThumbprint: "tp",
          devicePrivateKeyJwk: { kty: "EC", crv: "P-256", d: "k" },
        },
        credentialRef: "remote-host:host-dev",
        addedAt: 1,
        connectionState: "ready",
      },
    ],
  })
})

afterEach(() => {
  useRemoteHostStore.setState({ hosts: [], activeHostId: null })
})

describe("devtunnel-route (ADR-0235 / D1.5)", () => {
  it("builds and validates https *.devtunnels.ms origins", () => {
    const url = buildDevTunnelPortUrl("box-1", "USW2", 27896)
    expect(url).toBe("https://box-1-27896.usw2.devtunnels.ms")
    expect(isDevTunnelUrl(url)).toBe(true)
    expect(isDevTunnelUrl("http://box-1-27896.usw2.devtunnels.ms")).toBe(false)
    expect(isDevTunnelUrl("https://evil.example.com")).toBe(false)
    expect(() => buildDevTunnelPortUrl("../escape", "usw2", 27896)).toThrow()
  })

  it("gets, sets, and clears the published tunnel route through host.admin RPCs", async () => {
    const createTransport = () => ({
      call: mockCall,
      subscribe: () => () => undefined,
      destroy: mockDestroy,
    })

    mockCall.mockResolvedValueOnce({ enabled: true, port: 27896, publishedUrl: null })
    await expect(getHostTunnelRoute("host-dev", { createTransport })).resolves.toEqual({
      enabled: true,
      port: 27896,
      publishedUrl: null,
    })

    const url = "https://box-1-27896.usw2.devtunnels.ms"
    mockCall.mockResolvedValueOnce({ enabled: true, port: 27896, publishedUrl: url })
    await expect(
      setHostTunnelRoute(
        "host-dev",
        { publishedUrl: url, enableIngress: true },
        { createTransport }
      )
    ).resolves.toEqual({ enabled: true, port: 27896, publishedUrl: url })
    expect(mockCall).toHaveBeenCalledWith("companion_tunnel_route_set", {
      publishedUrl: url,
      enableIngress: true,
    })

    mockCall.mockResolvedValueOnce({ enabled: true, port: 27896, publishedUrl: null })
    await expect(clearHostTunnelRoute("host-dev", { createTransport })).resolves.toEqual({
      enabled: true,
      port: 27896,
      publishedUrl: null,
    })
    expect(mockDestroy).toHaveBeenCalledTimes(3)
  })
})
