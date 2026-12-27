/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, act, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) =>
    params && Object.keys(params).length ? `${key}:${JSON.stringify(params)}` : key,
}))

const saveMock = jest.fn().mockResolvedValue(undefined)
let mockedSettings: Record<string, unknown> = {}

jest.mock("@/stores/settings/settings-store", () => {
  const state = () => ({
    settings: mockedSettings,
    save: async (change: (row: object) => object) => saveMock(change(mockedSettings)),
  })
  return {
    useSettingsStore: Object.assign(<T,>(selector: (s: unknown) => T) => selector(state()), {
      getState: state,
    }),
  }
})

jest.mock("@/lib/network/ip-info", () => ({
  fetchIpInfo: jest.fn(),
  onIpInfoReset: (listener: () => void) => {
    mockResetListeners.add(listener)
    return () => mockResetListeners.delete(listener)
  },
}))
const mockResetListeners = new Set<() => void>()
/** The proxy or the network changed. */
const changePath = () =>
  act(async () => {
    for (const listener of [...mockResetListeners]) listener()
  })
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  // Modules ask at load, before anything in this file ran.
  isTauri: jest.fn(() => false),
}))
let snapshot: Record<string, unknown> = {}
jest.mock("@/hooks/use-network-snapshot", () => ({
  useNetworkSnapshot: () => ({ loading: false, snapshot, refresh: jest.fn() }),
}))
const writeClipboardText = jest.fn((_text: string) => Promise.resolve())
jest.mock("@/lib/tauri/clipboard", () => ({
  writeClipboardText: (text: string) => writeClipboardText(text),
}))

// eslint-disable-next-line @typescript-eslint/no-require-imports
const ipInfoModule = require("@/lib/network/ip-info") as { fetchIpInfo: jest.Mock }
const fetchIpInfoMock = ipInfoModule.fetchIpInfo

import { isTauri } from "@/lib/platform/detect"
import { NetworkIpInfoTab } from "./ip-info-tab"
import { DEFAULT_NETWORK_PROXY_SETTINGS } from "@/types/network/proxy"

async function mount() {
  await act(async () => {
    render(<NetworkIpInfoTab />)
  })
}

beforeEach(() => {
  saveMock.mockClear()
  fetchIpInfoMock.mockReset()
  fetchIpInfoMock.mockResolvedValue({ ok: true, info: { ip: "1.2.3.4" } })
  mockedSettings = { networkProxy: { ...DEFAULT_NETWORK_PROXY_SETTINGS } }
  jest.mocked(isTauri).mockReturnValue(false)
  snapshot = { interfaces: [], activeTunnels: [], systemProxy: null }
  writeClipboardText.mockClear()
})

describe("NetworkIpInfoTab", () => {
  it("auto-fetches on mount when enabled and renders the IP", async () => {
    fetchIpInfoMock.mockResolvedValue({
      ok: true,
      info: { ip: "203.0.113.7", city: "Berlin", org: "AS3320 Telekom" },
    })
    await mount()
    expect(fetchIpInfoMock).toHaveBeenCalled()
    await waitFor(() => {
      expect(screen.getByText("203.0.113.7")).toBeInTheDocument()
    })
    expect(screen.getByText("Berlin")).toBeInTheDocument()
    expect(screen.getByText("AS3320 Telekom")).toBeInTheDocument()
  })

  it("does not fetch and shows the disabled notice when the switch is off", async () => {
    mockedSettings = {
      networkProxy: { ...DEFAULT_NETWORK_PROXY_SETTINGS, ipLookupEnabled: false },
    }
    await mount()
    expect(fetchIpInfoMock).not.toHaveBeenCalled()
    expect(screen.getByTestId("ip-info-disabled")).toBeInTheDocument()
  })

  it("renders the error card on a failed lookup", async () => {
    fetchIpInfoMock.mockResolvedValue({ ok: false, error: "HTTP 429" })
    await mount()
    await waitFor(() => {
      expect(screen.getByTestId("ip-info-error")).toBeInTheDocument()
    })
    expect(screen.getByTestId("ip-info-error").textContent).toContain("HTTP 429")
  })

  it("persists the toggle when flipped off", async () => {
    await mount()
    const toggle = screen.getByLabelText("ipInfo.enableLabel")
    await act(async () => {
      fireEvent.click(toggle)
    })
    expect(saveMock).toHaveBeenCalled()
    expect(saveMock.mock.calls[0][0].networkProxy.ipLookupEnabled).toBe(false)
  })

  it("re-fetches when the refresh button is clicked", async () => {
    await mount()
    fetchIpInfoMock.mockClear()
    await act(async () => {
      fireEvent.click(screen.getByLabelText("ipInfo.refresh"))
    })
    expect(fetchIpInfoMock).toHaveBeenCalledTimes(1)
  })

  it("shows loading skeleton immediately while initial auto-fetch is in flight (N4)", () => {
    fetchIpInfoMock.mockReturnValue(new Promise(() => {}))
    render(<NetworkIpInfoTab />)
    expect(screen.getByTestId("ip-info-loading")).toBeInTheDocument()
  })

  describe("on a desktop with an active proxy", () => {
    const manualProxy = {
      ...DEFAULT_NETWORK_PROXY_SETTINGS,
      mode: "manual",
      host: "127.0.0.1",
      port: 7890,
    }
    const bypassCalls = () =>
      fetchIpInfoMock.mock.calls.filter(([options]) => options?.bypassProxy === true)

    beforeEach(() => {
      jest.mocked(isTauri).mockReturnValue(true)
      mockedSettings = { networkProxy: manualProxy }
      fetchIpInfoMock.mockImplementation(async ({ bypassProxy }) =>
        bypassProxy
          ? { ok: true, info: { ip: "198.51.100.9" } }
          : { ok: true, info: { ip: "203.0.113.7" } }
      )
    })

    it("goes around the proxy only when asked to compare (D01)", async () => {
      await mount()
      await act(async () => {
        fireEvent.click(screen.getByLabelText("ipInfo.refresh"))
      })
      expect(bypassCalls()).toHaveLength(0)
      expect(screen.queryByTestId("ip-info-direct")).not.toBeInTheDocument()

      await act(async () => {
        fireEvent.click(screen.getByTestId("ip-info-compare"))
      })
      expect(bypassCalls()).toHaveLength(1)
      expect(screen.getByTestId("ip-info-direct")).toHaveTextContent("198.51.100.9")
    })

    it("shows the proxy's address while the direct lookup is still out (D03)", async () => {
      fetchIpInfoMock.mockImplementation(({ bypassProxy }) =>
        bypassProxy
          ? new Promise(() => {})
          : Promise.resolve({ ok: true, info: { ip: "203.0.113.7" } })
      )
      await mount()
      await act(async () => {
        fireEvent.click(screen.getByTestId("ip-info-compare"))
      })
      expect(screen.getByText("203.0.113.7")).toBeInTheDocument()
      expect(screen.getByTestId("ip-info-direct-loading")).toBeInTheDocument()
    })

    it("asks again before it goes around the proxy on another network", async () => {
      await mount()
      const compare = () =>
        act(async () => {
          fireEvent.click(screen.getByTestId("ip-info-compare"))
        })
      await compare()
      expect(bypassCalls()).toHaveLength(1)

      fetchIpInfoMock.mockClear()
      await changePath()
      await changePath()
      expect(bypassCalls()).toHaveLength(0)
      expect(fetchIpInfoMock).toHaveBeenCalledTimes(2)
      expect(screen.queryByTestId("ip-info-direct")).not.toBeInTheDocument()

      await compare()
      expect(bypassCalls()).toHaveLength(1)
      await act(async () => {
        fireEvent.click(screen.getByLabelText("ipInfo.refresh"))
      })
      expect(bypassCalls()).toHaveLength(2)
    })

    it.each([
      [true, true],
      [true, false],
      [false, true],
      [false, false],
    ])("shows each route's own outcome (proxy %s, direct %s)", async (viaProxy, around) => {
      const answer = (ok: boolean, ip: string) =>
        ok ? { ok, info: { ip }, provider: "ipinfo.io" } : { ok, error: `${ip} unreachable` }
      fetchIpInfoMock.mockImplementation(async ({ bypassProxy }) =>
        bypassProxy ? answer(around, "198.51.100.9") : answer(viaProxy, "203.0.113.7")
      )
      await mount()
      await act(async () => {
        fireEvent.click(screen.getByTestId("ip-info-compare"))
      })
      for (const [testId, ok, ip] of [
        ["ip-info", viaProxy, "203.0.113.7"],
        ["ip-info-direct", around, "198.51.100.9"],
      ] as const) {
        expect(screen.getByTestId(ok ? testId : `${testId}-error`)).toHaveTextContent(ip)
        expect(screen.queryByTestId(ok ? `${testId}-error` : testId)).not.toBeInTheDocument()
      }
      const services = 'ipInfo.providerBadge:{"provider":"ipinfo.io"}'
      expect(screen.queryAllByText(services)).toHaveLength(Number(viaProxy) + Number(around))
    })
  })

  it("offers no comparison where there is no proxy to go around", async () => {
    jest.mocked(isTauri).mockReturnValue(true)
    await mount()
    expect(screen.queryByTestId("ip-info-compare")).not.toBeInTheDocument()
  })

  it("says so when the system does not report its resolvers", async () => {
    snapshot = { ...snapshot, dnsServers: null }
    await mount()
    expect(screen.getByTestId("ip-info-dns")).toHaveTextContent("ipInfo.dnsUnknown")
  })

  it("masks resolver addresses in the copied diagnostics", async () => {
    snapshot = { ...snapshot, dnsServers: ["10.20.30.53"] }
    await mount()
    expect(screen.getByTestId("ip-info-dns")).toHaveTextContent("10.20.30.53")
    await act(async () => {
      fireEvent.click(screen.getByTestId("ip-info-copy"))
    })
    const copied = writeClipboardText.mock.calls[0]?.[0]
    expect(copied).toContain("DNS: 10.20.")
    expect(copied).not.toContain("10.20.30.53")
  })
})
