/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, act, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn(),
}))

jest.mock("@/lib/tauri", () => ({
  isTauri: jest.fn(),
}))

// eslint-disable-next-line @typescript-eslint/no-require-imports
const tauriCoreModule = require("@tauri-apps/api/core") as { invoke: jest.Mock }
const invokeMock = tauriCoreModule.invoke

// eslint-disable-next-line @typescript-eslint/no-require-imports
const tauriModule = require("@/lib/tauri") as { isTauri: jest.Mock }
const isTauriMock = tauriModule.isTauri

import { notifyNetworkProxyApplied } from "@/lib/network/proxy-events"
import { NetworkTestTab } from "./test-tab"

beforeEach(() => {
  invokeMock.mockClear()
  isTauriMock.mockReturnValue(true)
})

describe("NetworkTestTab", () => {
  it("renders the URL input + Run button", () => {
    render(<NetworkTestTab />)
    expect(screen.getByLabelText("test.urlLabel")).toBeInTheDocument()
    expect(screen.getByText("test.run")).toBeInTheDocument()
  })

  it("disables the button while running", async () => {
    let resolve: ((v: unknown) => void) | null = null
    invokeMock.mockReturnValue(new Promise((r) => (resolve = r)))
    render(<NetworkTestTab />)
    fireEvent.click(screen.getByText("test.run"))
    expect(screen.getByText("test.running")).toBeInTheDocument()
    await act(async () => {
      resolve?.({ ok: true, latencyMs: 42, status: 200 })
    })
  })

  it("renders the success card with latency + status", async () => {
    invokeMock.mockResolvedValue({
      ok: true,
      latencyMs: 123,
      status: 200,
      route: { kind: "proxy", protocol: "http", host: "127.0.0.1", port: 7890 },
    })
    render(<NetworkTestTab />)
    await act(async () => {
      fireEvent.click(screen.getByText("test.run"))
    })
    await waitFor(() => {
      expect(screen.getByText("test.success")).toBeInTheDocument()
    })
    expect(screen.getByText("123 ms")).toBeInTheDocument()
    expect(screen.getByText("200")).toBeInTheDocument()
    expect(screen.getByText("http://127.0.0.1:7890")).toBeInTheDocument()
  })

  it("renders the failure card with the error message", async () => {
    invokeMock.mockResolvedValue({
      ok: false,
      latencyMs: 50,
      error: "connection refused",
    })
    render(<NetworkTestTab />)
    await act(async () => {
      fireEvent.click(screen.getByText("test.run"))
    })
    await waitFor(() => {
      expect(screen.getByText("test.failure")).toBeInTheDocument()
    })
    expect(screen.getByText(/connection refused/)).toBeInTheDocument()
  })

  it("handles invoke rejection by surfacing the error in the card", async () => {
    invokeMock.mockRejectedValue(new Error("boom"))
    render(<NetworkTestTab />)
    await act(async () => {
      fireEvent.click(screen.getByText("test.run"))
    })
    await waitFor(() => {
      expect(screen.getByText(/boom/)).toBeInTheDocument()
    })
    // Nothing was sent, so there is no time to show.
    expect(screen.getByTestId("proxy-test-latency")).toHaveTextContent("test.failedAfter: —")
  })

  it("names the step that failed, and tells a real 0 ms from an unknown time", async () => {
    invokeMock.mockResolvedValueOnce({
      ok: false,
      latencyMs: 0,
      error: "error sending request",
      failure: "proxy-refused",
      errorCode: "PROXY_CONNECT_FAILED",
    })
    render(<NetworkTestTab />)
    await act(async () => {
      fireEvent.click(screen.getByText("test.run"))
    })
    expect(screen.getByTestId("proxy-test-failure")).toHaveTextContent(
      "test.failureKind.proxy-refused"
    )
    expect(screen.getByTestId("proxy-test-latency")).toHaveTextContent("test.failedAfter: 0 ms")
  })

  it("keeps a result with the target it was measured on", async () => {
    let answer: (result: object) => void = () => {}
    invokeMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    render(<NetworkTestTab />)
    fireEvent.click(screen.getByTestId("proxy-test-preset-github"))
    fireEvent.click(screen.getByText("test.run"))
    fireEvent.click(screen.getByTestId("proxy-test-preset-openai"))
    await act(async () => answer({ ok: true, latencyMs: 9, status: 200 }))
    expect(screen.getByLabelText("test.urlLabel")).toHaveValue("https://api.openai.com/v1/models")
    expect(screen.getByTestId("proxy-test-target")).toHaveTextContent("https://api.github.com")
  })

  it("drops results of the path before, shown or still on their way", async () => {
    invokeMock.mockResolvedValueOnce({ ok: true, latencyMs: 9, status: 200 })
    render(<NetworkTestTab />)
    await act(async () => {
      fireEvent.click(screen.getByText("test.run"))
    })
    expect(screen.getByTestId("proxy-test-target")).toBeInTheDocument()
    act(() => notifyNetworkProxyApplied())
    expect(screen.queryByTestId("proxy-test-target")).not.toBeInTheDocument()
    expect(screen.queryByTestId("proxy-test-stale")).not.toBeInTheDocument()

    let answer: (result: object) => void = () => {}
    invokeMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
    fireEvent.click(screen.getByText("test.run"))
    act(() => notifyNetworkProxyApplied())
    await act(async () => answer({ ok: true, latencyMs: 9, status: 200 }))
    expect(screen.queryByTestId("proxy-test-target")).not.toBeInTheDocument()
    expect(screen.getByTestId("proxy-test-stale")).toBeInTheDocument()
    expect(screen.getByText("test.run")).toBeEnabled()
  })

  it("shows the web-unsupported notice and disables send when not in Tauri", () => {
    isTauriMock.mockReturnValue(false)
    render(<NetworkTestTab />)
    expect(screen.getByText("test.webUnsupported")).toBeInTheDocument()
    expect(screen.getByText("test.run").closest("button")).toBeDisabled()
  })

  it("lets users switch URLs via accessible preset buttons and run batch tests", async () => {
    invokeMock.mockResolvedValue({
      ok: false,
      status: 407,
      latencyMs: 31,
      reachability: "proxy-auth-required",
    })
    render(<NetworkTestTab />)
    fireEvent.click(screen.getByTestId("proxy-test-preset-github"))
    expect(screen.getByLabelText("test.urlLabel")).toHaveValue("https://api.github.com")

    await act(async () => {
      fireEvent.click(screen.getByTestId("proxy-test-batch"))
    })
    await waitFor(() => {
      expect(screen.getByTestId("proxy-test-batch-results")).toBeInTheDocument()
    })
    expect(screen.getAllByText("test.proxyAuthRequired").length).toBeGreaterThanOrEqual(1)
  })

  it("renders direct connection text only for an explicit direct route", async () => {
    invokeMock.mockResolvedValue({
      ok: true,
      latencyMs: 12,
      status: 204,
      route: { kind: "direct", reason: "off" },
    })
    render(<NetworkTestTab />)
    await act(async () => {
      fireEvent.click(screen.getByText("test.run"))
    })
    await waitFor(() => {
      expect(screen.getByText("test.directConnection")).toBeInTheDocument()
    })
  })

  it.each([
    ["auth-required", 401, "test.authRequiredReachable"],
    // Not about credentials: saying so would send people to change their key.
    ["http-error", 404, "test.answeredReachable"],
    ["http-error", 429, "test.answeredReachable"],
  ])(
    "names a reachable target's %s answer (%i) for what it is",
    async (reachability, status, heading) => {
      invokeMock.mockResolvedValue({ ok: true, latencyMs: 198, status, reachability })
      render(<NetworkTestTab />)
      await act(async () => {
        fireEvent.click(screen.getByText("test.run"))
      })
      expect(await screen.findByText(heading)).toBeInTheDocument()
      expect(screen.getByText(String(status))).toBeInTheDocument()
      expect(screen.queryByTestId("proxy-test-segments")).not.toBeInTheDocument()
    }
  )

  it.each([
    [{ kind: "proxy", protocol: "http", host: "127.0.0.1", port: 7897 }, "test.segmentsProxyHint"],
    [{ kind: "direct", reason: "off" }, "test.segmentsHint"],
  ])(
    "shows setup times as their own connection's, not as parts of the latency",
    async (route, hint) => {
      // The probe connection took longer than the request itself.
      const timing = { latencyMs: 100, dnsMs: 40, tcpMs: 50, tlsMs: 60 }
      invokeMock.mockResolvedValue({
        ok: true,
        status: 200,
        reachability: "reachable",
        route,
        ...timing,
      })
      render(<NetworkTestTab />)
      await act(async () => {
        fireEvent.click(screen.getByText("test.run"))
      })
      const segments = await screen.findByTestId("proxy-test-segments")
      expect(segments).toHaveTextContent(hint)
      expect(segments.textContent).not.toContain("ttfb")
      expect(screen.getByText("100 ms")).toBeInTheDocument()
    }
  )
})
