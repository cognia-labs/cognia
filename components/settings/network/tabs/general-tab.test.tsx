/**
 * @jest-environment jsdom
 */

import { render, screen, fireEvent, act, cleanup } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, params?: Record<string, unknown>) => {
    if (params && Object.keys(params).length) {
      return `${key}:${JSON.stringify(params)}`
    }
    return key
  },
}))

let mockCfg: NetworkProxySettings
let mockApplied = true
/** What each save changed, worked out from the settings as they were stored. */
const saved: Array<Partial<NetworkProxySettings> | null> = []

jest.mock("@/stores/network-proxy", () => ({
  useNetworkProxy: () => mockCfg,
  saveNetworkProxy: jest.fn(async (change) => {
    saved.push(typeof change === "function" ? change(mockCfg) : change)
    return mockApplied
  }),
  enableAutoProxy: jest.fn(),
  hasProxyPassword: jest.fn(),
  updateProxyPassword: jest.fn(),
}))
let mockTauri = true
jest.mock("@/lib/tauri", () => ({ isTauri: () => mockTauri }))
jest.mock("@/lib/platform/window-role", () => ({ isMainAppWindow: () => true }))
let mockSnapshot: Record<string, unknown> = {}
jest.mock("@/hooks/use-network-snapshot", () => ({
  useNetworkSnapshot: () => ({ snapshot: mockSnapshot }),
}))
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))

// The panel has its own suite; here it only has to be mounted.
jest.mock("@/components/settings/network/proxy-application-status", () => ({
  ProxyApplicationStatus: () => <div data-testid="proxy-application-status-mounted" />,
}))

import { toast } from "sonner"
import {
  enableAutoProxy,
  hasProxyPassword,
  saveNetworkProxy,
  updateProxyPassword,
} from "@/stores/network-proxy"
import { DEFAULT_NETWORK_PROXY_SETTINGS, type NetworkProxySettings } from "@/types/network/proxy"
import { NetworkGeneralTab } from "./general-tab"

const saveMock = jest.mocked(saveNetworkProxy)
const enableAutoMock = jest.mocked(enableAutoProxy)
const hasPasswordMock = jest.mocked(hasProxyPassword)
const updateProxyPasswordMock = jest.mocked(updateProxyPassword)

const configure = (patch: Partial<NetworkProxySettings>) => {
  mockCfg = { ...DEFAULT_NETWORK_PROXY_SETTINGS, ...patch }
}

beforeEach(() => {
  jest.clearAllMocks()
  saved.length = 0
  mockApplied = true
  mockTauri = true
  mockSnapshot = { activeTunnels: [], systemProxy: null }
  hasPasswordMock.mockResolvedValue(false)
  updateProxyPasswordMock.mockResolvedValue({ configured: true, applied: true })
  configure({})
})

describe("NetworkGeneralTab", () => {
  it("shows where the applied policy is in effect above the form", () => {
    render(<NetworkGeneralTab />)
    expect(screen.getByTestId("proxy-application-status-mounted")).toBeInTheDocument()
  })

  it("renders the mode radio with three options", () => {
    render(<NetworkGeneralTab />)
    expect(screen.getByText("mode.off")).toBeInTheDocument()
    expect(screen.getByText("mode.manual")).toBeInTheDocument()
    expect(screen.getByText("mode.auto")).toBeInTheDocument()
  })

  it("disables host/port inputs when mode is off", () => {
    configure({ mode: "off" })
    render(<NetworkGeneralTab />)
    const hostInput = screen.getByLabelText("form.host") as HTMLInputElement
    expect(hostInput.disabled).toBe(true)
  })

  it("enables host/port inputs when mode is manual", () => {
    configure({ mode: "manual" })
    render(<NetworkGeneralTab />)
    const hostInput = screen.getByLabelText("form.host") as HTMLInputElement
    expect(hostInput.disabled).toBe(false)
  })

  it("commits host on blur, not on every keystroke, and saves once", async () => {
    configure({ mode: "manual" })
    render(<NetworkGeneralTab />)
    const hostInput = screen.getByLabelText("form.host") as HTMLInputElement
    // Typing does NOT persist — the draft lives in local state.
    await act(async () => {
      fireEvent.change(hostInput, { target: { value: "127.0.0.1" } })
    })
    expect(saveMock).not.toHaveBeenCalled()
    // Blur commits the draft.
    await act(async () => {
      fireEvent.blur(hostInput)
    })
    expect(saveMock).toHaveBeenCalled()
    expect(saved[0]?.host).toBe("127.0.0.1")
    expect(saveMock).toHaveBeenCalledTimes(1)
  })

  it("commits host on Enter", async () => {
    configure({ mode: "manual" })
    render(<NetworkGeneralTab />)
    const hostInput = screen.getByLabelText("form.host") as HTMLInputElement
    await act(async () => {
      fireEvent.change(hostInput, { target: { value: "10.0.0.9" } })
    })
    // Enter blurs the field, which commits.
    await act(async () => {
      fireEvent.keyDown(hostInput, { key: "Enter" })
      fireEvent.blur(hostInput)
    })
    expect(saved[0]?.host).toBe("10.0.0.9")
  })

  it.each(["70000", "65536", "0", "80.5", "-1", "1e3", "80x"])(
    "keeps %s in the field with an error instead of storing another port",
    async (typed) => {
      configure({ mode: "manual", port: 7890 })
      render(<NetworkGeneralTab />)
      const portInput = screen.getByLabelText("form.port") as HTMLInputElement
      await act(async () => {
        fireEvent.change(portInput, { target: { value: typed } })
        fireEvent.blur(portInput)
      })
      expect(saveMock).not.toHaveBeenCalled()
      expect(portInput).toHaveValue(typed)
      expect(screen.getByRole("alert")).toHaveTextContent("form.portError")
    }
  )

  it.each([
    ["1", 1],
    ["65535", 65535],
    ["", 0],
  ])("stores port %p", async (typed, port) => {
    configure({ mode: "manual", port: 7890 })
    render(<NetworkGeneralTab />)
    const portInput = screen.getByLabelText("form.port")
    await act(async () => {
      fireEvent.change(portInput, { target: { value: typed } })
      fireEvent.blur(portInput)
    })
    expect(saved).toEqual([{ port }])
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("does not persist when a text field is blurred unchanged", async () => {
    configure({ mode: "manual", host: "1.2.3.4" })
    render(<NetworkGeneralTab />)
    const hostInput = screen.getByLabelText("form.host") as HTMLInputElement
    await act(async () => {
      fireEvent.focus(hostInput)
      fireEvent.blur(hostInput)
    })
    expect(saveMock).not.toHaveBeenCalled()
  })

  it("adds a bypass entry on Enter", async () => {
    configure({ mode: "manual" })
    render(<NetworkGeneralTab />)
    const bypassInput = screen.getByLabelText("form.bypass") as HTMLInputElement
    await act(async () => {
      fireEvent.change(bypassInput, { target: { value: ".internal" } })
    })
    await act(async () => {
      fireEvent.keyDown(bypassInput, { key: "Enter" })
    })
    expect(saveMock).toHaveBeenCalled()
    expect(saved[0]?.bypass).toContain(".internal")
  })

  it("does not add a duplicate bypass entry", async () => {
    configure({ mode: "manual", bypass: ["localhost", ".internal"] })
    render(<NetworkGeneralTab />)
    const bypassInput = screen.getByLabelText("form.bypass") as HTMLInputElement
    await act(async () => {
      fireEvent.change(bypassInput, { target: { value: ".internal" } })
      fireEvent.keyDown(bypassInput, { key: "Enter" })
    })
    expect(saved).toEqual([{ bypass: ["localhost", ".internal"] }])
  })

  it("stores a typed address pattern as a range and refuses what the list cannot express", async () => {
    configure({ mode: "manual", bypass: [] })
    render(<NetworkGeneralTab />)
    const bypassInput = screen.getByLabelText("form.bypass")
    await act(async () => {
      fireEvent.change(bypassInput, { target: { value: "192.168.*, build-*.test" } })
    })
    await act(async () => {
      fireEvent.keyDown(bypassInput, { key: "Enter" })
    })
    expect(saved).toEqual([{ bypass: ["192.168.0.0/16"] }])
    expect(bypassInput).toHaveValue("build-*.test")
    expect(screen.getByRole("alert")).toHaveTextContent("build-*.test")
  })

  it("toggling the proxyWebsockets switch persists the new value", async () => {
    configure({ mode: "manual", proxyWebsockets: true })
    render(<NetworkGeneralTab />)
    const wsSwitch = screen.getByLabelText("form.proxyWebsocketsLabel")
    await act(async () => {
      fireEvent.click(wsSwitch)
    })
    expect(saveMock).toHaveBeenCalled()
    expect(saved[0]?.proxyWebsockets).toBe(false)
  })

  it("commits port on Enter", async () => {
    configure({ mode: "manual" })
    render(<NetworkGeneralTab />)
    const portInput = screen.getByLabelText("form.port") as HTMLInputElement
    await act(async () => {
      fireEvent.change(portInput, { target: { value: "7890" } })
    })
    await act(async () => {
      fireEvent.keyDown(portInput, { key: "Enter" })
      fireEvent.blur(portInput)
    })
    expect(saved[0]?.port).toBe(7890)
  })

  it("replaces a password in keyring without persisting it in Dexie", async () => {
    configure({ mode: "manual" })
    render(<NetworkGeneralTab />)
    const passwordInput = screen.getByLabelText("form.password") as HTMLInputElement
    await act(async () => {
      fireEvent.change(passwordInput, { target: { value: "s3cret" } })
      fireEvent.keyDown(passwordInput, { key: "Enter" })
      fireEvent.blur(passwordInput)
    })
    expect(updateProxyPasswordMock).toHaveBeenCalledWith({
      kind: "replace",
      value: "s3cret",
    })
    expect(JSON.stringify(saveMock.mock.calls)).not.toContain("s3cret")
  })

  it("keeps an existing credential until the explicit clear action is used", async () => {
    hasPasswordMock.mockResolvedValue(true)
    configure({ mode: "manual", username: "alice" })
    render(<NetworkGeneralTab />)

    await act(async () => undefined)
    const passwordInput = screen.getByLabelText("form.password") as HTMLInputElement
    await act(async () => {
      fireEvent.focus(passwordInput)
      fireEvent.blur(passwordInput)
    })
    expect(updateProxyPasswordMock).not.toHaveBeenCalled()

    // The password is gone; that the proxy cannot work without one is another fact.
    updateProxyPasswordMock.mockResolvedValue({ configured: false, applied: false })
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "form.clearPassword" }))
    })
    expect(updateProxyPasswordMock).toHaveBeenCalledWith({ kind: "clear" })
    expect(screen.queryByRole("button", { name: "form.clearPassword" })).not.toBeInTheDocument()
    expect(screen.queryByText("form.passwordKeyringError")).not.toBeInTheDocument()
    expect(screen.getByText("form.passwordNotice.cleared")).toBeInTheDocument()
  })

  it("shows a stored password while the proxy is off, and a keyring failure as one", async () => {
    hasPasswordMock.mockResolvedValue(true)
    configure({ mode: "off", username: "alice" })
    const { unmount } = render(<NetworkGeneralTab />)
    expect(await screen.findByRole("button", { name: "form.clearPassword" })).toBeInTheDocument()
    unmount()

    updateProxyPasswordMock.mockRejectedValue(new Error("locked"))
    configure({ mode: "manual", username: "alice" })
    render(<NetworkGeneralTab />)
    const clear = await screen.findByRole("button", { name: "form.clearPassword" })
    await act(async () => {
      fireEvent.click(clear)
    })
    expect(screen.getByText("form.passwordKeyringError")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "form.clearPassword" })).toBeInTheDocument()
  })

  it("does not open the keyring for a proxy without a username", async () => {
    configure({ mode: "manual" })
    render(<NetworkGeneralTab />)
    await act(async () => undefined)
    expect(hasPasswordMock).not.toHaveBeenCalled()
  })

  it("a non-Enter keydown does not commit", async () => {
    configure({ mode: "manual" })
    render(<NetworkGeneralTab />)
    const hostInput = screen.getByLabelText("form.host") as HTMLInputElement
    await act(async () => {
      fireEvent.change(hostInput, { target: { value: "9.9.9.9" } })
      fireEvent.keyDown(hostInput, { key: "a" })
    })
    expect(saveMock).not.toHaveBeenCalled()
  })

  it("selecting a mode persists it immediately", async () => {
    configure({ mode: "off" })
    render(<NetworkGeneralTab />)
    await act(async () => {
      fireEvent.click(screen.getByText("mode.manual"))
    })
    expect(saveMock).toHaveBeenCalled()
    expect(saved[0]?.mode).toBe("manual")
  })

  it("removes a bypass entry when its badge is clicked", async () => {
    configure({ mode: "manual", bypass: ["localhost", ".internal"] })
    render(<NetworkGeneralTab />)
    await act(async () => {
      fireEvent.click(screen.getByLabelText('form.removeBypass:{"entry":".internal"}'))
    })
    expect(saveMock).toHaveBeenCalled()
    expect(saved[0]?.bypass).not.toContain(".internal")
  })

  it("commits username on blur with the new value", async () => {
    configure({ mode: "manual" })
    render(<NetworkGeneralTab />)
    const usernameInput = screen.getByLabelText("form.username") as HTMLInputElement
    await act(async () => {
      fireEvent.change(usernameInput, { target: { value: "alice" } })
      fireEvent.keyDown(usernameInput, { key: "Enter" })
      fireEvent.blur(usernameInput)
    })
    expect(saveMock).toHaveBeenCalled()
    expect(saved[0]?.username).toBe("alice")
  })
})

describe("NetworkGeneralTab — automatic mode", () => {
  const choose = (mode: string) =>
    act(async () => {
      fireEvent.click(screen.getByText(`mode.${mode}`))
    })

  it("never stores the mode without an endpoint", async () => {
    enableAutoMock.mockResolvedValue("not-found")
    render(<NetworkGeneralTab />)
    await choose("auto")
    expect(saveMock).not.toHaveBeenCalled()
    expect(screen.getByTestId("network-auto-notice")).toHaveTextContent("autoMode.not-found")
    expect(screen.getByRole("radio", { name: /mode\.off/ })).toBeChecked()
  })

  it("says when the stored endpoint was kept, and when the scan failed", async () => {
    enableAutoMock.mockResolvedValueOnce("kept")
    configure({ mode: "manual", host: "127.0.0.1", port: 7890 })
    const { unmount } = render(<NetworkGeneralTab />)
    await choose("auto")
    expect(screen.getByTestId("network-auto-notice")).toHaveTextContent("127.0.0.1:7890")
    unmount()

    enableAutoMock.mockRejectedValueOnce(new Error("ipc"))
    render(<NetworkGeneralTab />)
    await choose("auto")
    expect(screen.getByTestId("network-auto-notice")).toHaveTextContent("autoMode.failed")
  })

  it("lets a later choice win over a scan that is still running", async () => {
    let finish: (outcome: "superseded") => void = () => {}
    let stillWanted: (() => boolean) | undefined
    enableAutoMock.mockImplementation((wanted) => {
      stillWanted = wanted
      return new Promise((resolve) => (finish = resolve))
    })
    render(<NetworkGeneralTab />)
    await choose("auto")
    expect(screen.getByText("autoMode.scanning")).toBeInTheDocument()
    expect(stillWanted?.()).toBe(true)

    await choose("off")
    expect(saved).toEqual([{ mode: "off" }])
    expect(stillWanted?.()).toBe(false)
    await act(async () => finish("superseded"))
    expect(screen.queryByText("autoMode.scanning")).not.toBeInTheDocument()
    expect(screen.queryByTestId("network-auto-notice")).not.toBeInTheDocument()
  })
})

describe("NetworkGeneralTab — system proxy", () => {
  const system = (patch: Record<string, unknown>) => {
    mockSnapshot = {
      activeTunnels: [],
      systemProxy: { source: "windows-registry", enabled: true, bypass: [], ...patch },
    }
  }
  const sync = () =>
    act(async () => {
      fireEvent.click(screen.getByTestId("network-sync-os-proxy"))
    })

  it("copies the endpoint and the rules it can express, and names the others", async () => {
    system({ https: { host: "10.0.0.1", port: 8080 }, bypass: ["127.*", "<local>"] })
    configure({ bypass: ["mine.test"] })
    render(<NetworkGeneralTab />)
    await sync()
    expect(saved[0]).toMatchObject({
      mode: "manual",
      protocol: "http",
      host: "10.0.0.1",
      port: 8080,
      bypass: ["mine.test", "127.0.0.0/8", "localhost"],
    })
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("network-dropped-rules")).toHaveTextContent("<local>")
  })

  it("does not claim success when the native side refused the policy", async () => {
    mockApplied = false
    system({ socks: { host: "10.0.0.1", port: 1080 } })
    render(<NetworkGeneralTab />)
    await sync()
    expect(saveMock).toHaveBeenCalledTimes(1)
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith("systemSummary.followSystemRefused")
  })

  it("explains a script-only configuration instead of offering a copy", () => {
    system({ pacUrl: "http://wpad/wpad.dat" })
    render(<NetworkGeneralTab />)
    expect(screen.getByTestId("network-system-pac")).toHaveTextContent("systemSummary.pacOnly")
    expect(screen.queryByTestId("network-sync-os-proxy")).not.toBeInTheDocument()
  })

  it("says when the system uses different proxies per kind of target", () => {
    const place = { host: "10.0.0.1", port: 8080 }
    system({ http: place, https: place })
    const { unmount } = render(<NetworkGeneralTab />)
    expect(screen.queryByTestId("network-system-split")).not.toBeInTheDocument()
    unmount()
    system({ http: place, https: { host: "10.0.0.2", port: 8080 } })
    render(<NetworkGeneralTab />)
    expect(screen.getByTestId("network-system-split")).toHaveTextContent("10.0.0.2:8080")
  })
})

it("is read-only where the app has no connections of its own to route", async () => {
  mockTauri = false
  configure({ mode: "manual", username: "alice" })
  render(<NetworkGeneralTab />)
  await act(async () => undefined)
  expect(screen.getByTestId("network-read-only")).toBeInTheDocument()
  for (const field of ["form.host", "form.port", "form.username", "form.password", "form.bypass"]) {
    expect(screen.getByLabelText(field)).toBeDisabled()
  }
  for (const radio of screen.getAllByRole("radio")) expect(radio).toBeDisabled()
  expect(hasPasswordMock).not.toHaveBeenCalled()
})

describe("NetworkGeneralTab — host and port validation", () => {
  async function commitHost(value: string): Promise<HTMLInputElement> {
    configure({ mode: "manual" })
    render(<NetworkGeneralTab />)
    const input = screen.getByLabelText("form.host") as HTMLInputElement
    await act(async () => {
      fireEvent.change(input, { target: { value } })
      fireEvent.blur(input)
    })
    return input
  }

  it("names the specific mistake for each rejected host", async () => {
    // These were all accepted before, producing `http://http://proxy:8080` or
    // a double port, and surfacing much later as an opaque connect failure.
    for (const [value, reason] of [
      ["http://proxy.corp", "scheme"],
      ["user:pw@proxy.corp", "userinfo"],
      ["proxy.corp:8080", "port-in-host"],
      ["proxy.corp/path", "path"],
      ["proxy..corp", "malformed"],
    ] as const) {
      const input = await commitHost(value)
      expect(screen.getByRole("alert")).toHaveTextContent(`form.hostError.${reason}`)
      expect(input).toHaveAttribute("aria-invalid", "true")
      cleanup()
    }
  })

  it("accepts a plain host, an IPv4 literal and an IPv6 literal without complaint", async () => {
    for (const value of ["proxy.corp", "127.0.0.1", "::1", "[2001:db8::1]"]) {
      const input = await commitHost(value)
      expect(screen.queryByRole("alert")).toBeNull()
      expect(input).toHaveAttribute("aria-invalid", "false")
      cleanup()
    }
  })

  it("still persists a rejected host so the field never lies about what is stored", async () => {
    // Silently discarding the typed value would leave the input showing
    // something the app does not actually have.
    saveMock.mockClear()
    await commitHost("http://proxy.corp")
    expect(saved[0]?.host).toBe("http://proxy.corp")
  })

  it("clears the message once the host is corrected", async () => {
    configure({ mode: "manual" })
    render(<NetworkGeneralTab />)
    const input = screen.getByLabelText("form.host") as HTMLInputElement

    await act(async () => {
      fireEvent.change(input, { target: { value: "http://proxy.corp" } })
      fireEvent.blur(input)
    })
    expect(screen.getByRole("alert")).toBeInTheDocument()

    await act(async () => {
      fireEvent.change(input, { target: { value: "proxy.corp" } })
      fireEvent.blur(input)
    })
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("flags an out-of-range port but treats an empty field as unset", async () => {
    configure({ mode: "manual" })
    render(<NetworkGeneralTab />)
    const input = screen.getByLabelText("form.port") as HTMLInputElement

    await act(async () => {
      fireEvent.change(input, { target: { value: "0" } })
      fireEvent.blur(input)
    })
    expect(screen.getByRole("alert")).toHaveTextContent("form.portError")

    // Clearing the field is how a user unsets the port, not an error.
    await act(async () => {
      fireEvent.change(input, { target: { value: "" } })
      fireEvent.blur(input)
    })
    expect(screen.queryByRole("alert")).toBeNull()

    await act(async () => {
      fireEvent.change(input, { target: { value: "7890" } })
      fireEvent.blur(input)
    })
    expect(screen.queryByRole("alert")).toBeNull()
  })
})
