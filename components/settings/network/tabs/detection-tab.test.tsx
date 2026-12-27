/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, act, cleanup, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

let mockSettings: Record<string, unknown> | undefined
const saveMock = jest.fn()
jest.mock("@/stores/settings/settings-store", () => {
  const state = () => ({
    settings: { networkProxy: mockSettings },
    save: async (change: (row: object) => object) =>
      saveMock(change({ networkProxy: mockSettings })),
  })
  return {
    useSettingsStore: Object.assign(<T,>(selector: (s: unknown) => T) => selector(state()), {
      getState: state,
    }),
  }
})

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

import { DEFAULT_NETWORK_PROXY_SETTINGS } from "@/types/network/proxy"
import { NetworkDetectionTab } from "./detection-tab"

/** Render inside act so the mount-time auto-scan settles before assertions. */
async function mount() {
  await act(async () => {
    render(<NetworkDetectionTab />)
  })
}

beforeEach(() => {
  saveMock.mockClear()
  invokeMock.mockClear()
  isTauriMock.mockReturnValue(true)
  invokeMock.mockResolvedValue([])
  mockSettings = undefined
})

describe("NetworkDetectionTab", () => {
  it("auto-scans on mount without a button click", async () => {
    invokeMock.mockResolvedValue([
      {
        kind: "http",
        protocol: "http",
        verified: true,
        host: "127.0.0.1",
        port: 8080,
        label: "HTTP proxy @ 127.0.0.1:8080",
      },
    ])
    await mount()
    expect(invokeMock).toHaveBeenCalledWith("proxy_detect")
    await waitFor(() => {
      expect(screen.getByText("HTTP proxy @ 127.0.0.1:8080")).toBeInTheDocument()
    })
  })

  it("does not auto-scan outside Tauri", async () => {
    isTauriMock.mockReturnValue(false)
    await mount()
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("shows a 'Detect now' button", async () => {
    await mount()
    expect(screen.getByText("detection.button")).toBeInTheDocument()
  })

  it("renders empty state when no candidates are found", async () => {
    invokeMock.mockResolvedValue([])
    await mount()
    await act(async () => {
      fireEvent.click(screen.getByLabelText("detection.button"))
    })
    await waitFor(() => {
      expect(screen.getByText("detection.empty")).toBeInTheDocument()
    })
  })

  it("renders candidates and applies one", async () => {
    invokeMock.mockResolvedValue([
      {
        kind: "clash",
        protocol: "http",
        verified: true,
        host: "127.0.0.1",
        port: 7890,
        label: "Clash mixed @ 127.0.0.1:7890",
        version: "1.18.0",
      },
    ])
    await mount()
    await waitFor(() => {
      expect(screen.getByText("Clash mixed @ 127.0.0.1:7890")).toBeInTheDocument()
    })
    await act(async () => {
      fireEvent.click(screen.getByText("detection.apply"))
    })
    expect(saveMock).toHaveBeenCalled()
    const patch = saveMock.mock.calls[0][0]
    expect(patch.networkProxy.mode).toBe("auto")
    expect(patch.networkProxy.host).toBe("127.0.0.1")
    expect(patch.networkProxy.port).toBe(7890)
  })

  it("stores the protocol the handshake proved, not one guessed from the brand", async () => {
    invokeMock.mockResolvedValue([
      {
        kind: "clash",
        protocol: "socks5",
        verified: true,
        host: "127.0.0.1",
        port: 7891,
        label: "Clash @ 127.0.0.1:7891",
        version: "1.18.0",
      },
    ])
    await mount()
    expect(await screen.findByText("SOCKS5")).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByText("detection.apply"))
    })
    expect(saveMock.mock.calls[0][0].networkProxy).toMatchObject({
      mode: "auto",
      protocol: "socks5",
      port: 7891,
    })
  })

  it("marks an endpoint as in use only when protocol and mode match too", async () => {
    const found = { kind: "http", protocol: "http", verified: true, host: "127.0.0.1", port: 7890 }
    invokeMock.mockResolvedValue([{ ...found, label: "Local proxy" }])
    const stored = { ...DEFAULT_NETWORK_PROXY_SETTINGS, host: "127.0.0.1", port: 7890 }
    for (const [settings, inUse] of [
      [{ ...stored, mode: "auto", protocol: "http" }, true],
      [{ ...stored, mode: "auto", protocol: "socks5" }, false],
      [{ ...stored, mode: "manual", protocol: "http" }, false],
    ] as const) {
      mockSettings = settings
      await mount()
      const button = screen.getByText("detection.apply")
      if (inUse) expect(button).toBeDisabled()
      else expect(button).toBeEnabled()
      cleanup()
    }
  })

  it("says what an unproven endpoint is missing", async () => {
    const found = { kind: "http", protocol: "http", verified: false, host: "10.0.0.1" }
    invokeMock.mockResolvedValue([
      { ...found, port: 1, label: "Locked", authRequired: true },
      { ...found, port: 2, label: "Unproven" },
    ])
    await mount()
    expect(await screen.findByText("detection.authRequired")).toBeInTheDocument()
    expect(screen.getByText("detection.unverified")).toBeInTheDocument()
  })

  it("renders the error card when invoke rejects", async () => {
    invokeMock.mockRejectedValue(new Error("permission denied"))
    await mount()
    await waitFor(() => {
      expect(screen.getByText(/permission denied/)).toBeInTheDocument()
    })
  })

  it("renders client badge, evidence subtitle, and secured hint for attributed candidates", async () => {
    invokeMock.mockResolvedValue([
      {
        kind: "http",
        protocol: "http",
        verified: true,
        host: "127.0.0.1",
        port: 7897,
        label: "Clash Verge Rev @ 127.0.0.1:7897",
        client: "clash-verge-rev",
        clientName: "Clash Verge Rev",
        source: "config",
        controllerSecured: true,
      },
    ])
    await mount()
    await waitFor(() => {
      expect(screen.getByText("Clash Verge Rev @ 127.0.0.1:7897")).toBeInTheDocument()
    })
    expect(screen.getByText("Clash Verge Rev")).toBeInTheDocument()
    expect(
      screen.getByText(/detection\.source\.config · detection\.controllerSecured/)
    ).toBeInTheDocument()
  })

  it("renders process-source subtitle without the secured hint", async () => {
    invokeMock.mockResolvedValue([
      {
        kind: "clash",
        protocol: "http",
        verified: true,
        host: "127.0.0.1",
        port: 7890,
        label: "FlClash @ 127.0.0.1:7890",
        version: "1.18.0",
        client: "flclash",
        clientName: "FlClash",
        source: "process",
      },
    ])
    await mount()
    await waitFor(() => {
      expect(screen.getByText("FlClash")).toBeInTheDocument()
    })
    expect(screen.getByText("detection.source.process")).toBeInTheDocument()
    expect(screen.queryByText(/detection\.controllerSecured/)).not.toBeInTheDocument()
    expect(screen.getByText("v1.18.0")).toBeInTheDocument()
  })

  it("renders candidates no client claims without client details", async () => {
    invokeMock.mockResolvedValue([
      {
        kind: "http",
        protocol: "http",
        verified: true,
        host: "127.0.0.1",
        port: 8080,
        label: "HTTP proxy @ 127.0.0.1:8080",
      },
    ])
    await mount()
    await waitFor(() => {
      expect(screen.getByText("HTTP proxy @ 127.0.0.1:8080")).toBeInTheDocument()
    })
    // No client badge, no evidence subtitle, no secured hint.
    expect(screen.queryByText(/detection\.source\./)).not.toBeInTheDocument()
    expect(screen.queryByText(/detection\.controllerSecured/)).not.toBeInTheDocument()
    // Apply still works.
    await act(async () => {
      fireEvent.click(screen.getByText("detection.apply"))
    })
    expect(saveMock.mock.calls[0][0].networkProxy.port).toBe(8080)
  })

  it("shows a web-unsupported notice and skips invoke when not in Tauri", async () => {
    isTauriMock.mockReturnValue(false)
    await mount()
    await act(async () => {
      fireEvent.click(screen.getByLabelText("detection.button"))
    })
    expect(invokeMock).not.toHaveBeenCalled()
    expect(screen.getByText("detection.webUnsupported")).toBeInTheDocument()
  })

  describe("quick Clash status", () => {
    it("probes the controller on mount and shows the status line on a version hit", async () => {
      invokeMock.mockImplementation((cmd: string) =>
        cmd === "proxy_identify_clash" ? Promise.resolve("1.18.0") : Promise.resolve([])
      )
      await mount()
      expect(invokeMock).toHaveBeenCalledWith("proxy_identify_clash")
      expect(screen.getByText("detection.quickClash")).toBeInTheDocument()
    })

    it("renders no status line when the controller is absent", async () => {
      invokeMock.mockImplementation((cmd: string) =>
        cmd === "proxy_identify_clash" ? Promise.resolve(null) : Promise.resolve([])
      )
      await mount()
      expect(screen.queryByText("detection.quickClash")).not.toBeInTheDocument()
    })

    it("ignores non-string payloads from the quick probe", async () => {
      invokeMock.mockResolvedValue([])
      await mount()
      expect(screen.queryByText("detection.quickClash")).not.toBeInTheDocument()
    })

    it("skips the quick probe outside Tauri", async () => {
      isTauriMock.mockReturnValue(false)
      await mount()
      expect(invokeMock).not.toHaveBeenCalled()
    })

    it("swallows quick-probe failures silently", async () => {
      invokeMock.mockImplementation((cmd: string) =>
        cmd === "proxy_identify_clash"
          ? Promise.reject(new Error("probe boom"))
          : Promise.resolve([])
      )
      await mount()
      expect(screen.queryByText(/probe boom/)).not.toBeInTheDocument()
      expect(screen.queryByText("detection.quickClash")).not.toBeInTheDocument()
    })
  })
})
