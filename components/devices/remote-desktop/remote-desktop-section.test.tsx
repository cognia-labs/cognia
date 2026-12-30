import "fake-indexeddb/auto"
jest.mock("next-intl", () => {
  const messages = {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    remoteDesktop: require("@/i18n/messages/en/remoteDesktop.json"),
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    devices: require("@/i18n/messages/en/devices.json"),
  }
  return {
    NextIntlClientProvider: ({ children }: { children: React.ReactNode }) => children,
    useTranslations:
      (namespace: string) => (key: string, values?: Record<string, string | number>) => {
        const value = `${namespace}.${key}`
          .split(".")
          .reduce<unknown>(
            (at, part) =>
              at && typeof at === "object" ? (at as Record<string, unknown>)[part] : undefined,
            messages
          )
        return typeof value === "string"
          ? value.replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name] ?? `{${name}}`))
          : key
      },
  }
})
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const push = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))
const toastSuccess = jest.fn()
const toastError = jest.fn()
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccess(...args),
    error: (...args: unknown[]) => toastError(...args),
    warning: jest.fn(),
  },
}))
jest.mock("@/lib/tauri", () => ({ transport: { call: jest.fn() } }))
jest.mock("./native-desktop-viewer", () => ({
  NativeDesktopViewer: () => <div role="region" aria-label="Native viewer" />,
}))

const mockSandboxViewer = jest.fn((props: { containerId?: string }) => (
  <div role="region" aria-label="Sandbox viewer">
    {props.containerId}
  </div>
))
jest.mock("@/components/settings/automation/sandbox-desktop-viewer", () => ({
  SandboxDesktopViewer: (props: { containerId?: string }) => mockSandboxViewer(props),
}))

import { createSandboxConnectionRow, putSandboxConnection } from "@/lib/db/sandbox-connections"
import {
  __resetRemoteDesktopProvidersForTests,
  registerRemoteDesktopProvider,
} from "@/lib/remote-desktop/provider-registry"
import {
  LOCAL_REMOTE_DESKTOP_HOST,
  type RemoteDesktopBinding,
  type RemoteDesktopTarget,
} from "@/lib/remote-desktop/types"

import { RemoteDesktopSection } from "./remote-desktop-section"

function binding(overrides: Partial<RemoteDesktopBinding> = {}): RemoteDesktopBinding {
  return {
    id: "b1",
    providerId: "cognia-remote-desktop-vnc.vnc",
    adapter: "vnc",
    priority: 0,
    enabled: true,
    endpoint: {
      host: "nas.local",
      port: 5900,
      pinnedIp: "192.168.1.20",
      class: "private",
      confirmedAt: 1,
    },
    viewOnly: true,
    config: null,
    hasControlCredential: true,
    hasViewCredential: true,
    ...overrides,
  }
}

function target(overrides: Partial<RemoteDesktopTarget> = {}): RemoteDesktopTarget {
  return {
    id: "t1",
    name: "Studio",
    bindings: [binding()],
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function registerVnc() {
  registerRemoteDesktopProvider({
    providerId: "cognia-remote-desktop-vnc.vnc",
    pluginId: "cognia-remote-desktop-vnc",
    firstParty: true,
    definition: {
      id: "vnc",
      name: "VNC",
      integrationMode: "embedded",
      adapter: "vnc",
      defaultPort: 5900,
      capabilities: { viewOnlyPassword: true },
      viewer: { kind: "react", component: () => null },
    },
  })
}

const mockBootProviders = jest.fn(async (_key: string) => {})
const mockActivateProviders = jest.fn(async (_event: string) => {})
const mockReleaseView = jest.fn()
const mockRetainViews = jest.fn(() => mockReleaseView)
jest.mock("@/lib/boot/capabilities", () => ({
  ensureBootCapability: (key: string) => mockBootProviders(key),
}))
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({
    handleActivationEvent: mockActivateProviders,
    retainActivationViews: mockRetainViews,
  }),
}))

const LOCAL = LOCAL_REMOTE_DESKTOP_HOST

beforeEach(() => {
  push.mockReset()
  toastSuccess.mockReset()
  toastError.mockReset()
})
afterEach(() => __resetRemoteDesktopProvidersForTests())

describe("RemoteDesktopSection", () => {
  it("keeps selection across Host refreshes and clears it when the Host changes", async () => {
    const row = target({
      id: "sandbox:a",
      kind: "native",
      readOnly: true,
      bindings: [binding({ id: "native", adapter: "cognia-frames", endpoint: null })],
    })
    const deps = { list: async () => [row] }
    const section = (hostRef: string) => (
      <RemoteDesktopSection host={{ kind: "remote", hostRef }} deps={deps} />
    )
    const { rerender } = render(section("first"))
    await userEvent.click(await screen.findByRole("button", { name: "Open desktop" }))
    expect(screen.getByRole("region", { name: "Native viewer" })).toBeInTheDocument()
    rerender(section("first"))
    expect(screen.getByRole("region", { name: "Native viewer" })).toBeInTheDocument()
    rerender(section("second"))
    expect(screen.queryByRole("region", { name: "Native viewer" })).toBeNull()
    expect(await screen.findByRole("button", { name: "Open desktop" })).toBeEnabled()
  })
  it("lists both native kinds as labelled read-only rows without a plugin", async () => {
    const native = (id: string, provider: "docker" | "e2b") =>
      target({
        id,
        name: id,
        kind: "native",
        provider,
        readOnly: true,
        bindings: [
          binding({
            id: "native",
            adapter: "cognia-frames",
            providerId: "cognia-frames",
            endpoint: null,
            hasViewCredential: false,
            viewOnly: false,
          }),
        ],
      })
    render(
      <RemoteDesktopSection
        host={LOCAL}
        deps={{
          list: async () => [native("sandbox:a", "docker"), native("managed-desktop:b", "e2b")],
        }}
      />
    )
    expect(await screen.findByText("sandbox:a")).toBeInTheDocument()
    expect(screen.getByText("managed-desktop:b")).toBeInTheDocument()
    expect(screen.getAllByText("Managed by its owning service")).toHaveLength(2)
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull()
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull()
    expect(screen.getAllByRole("button", { name: "Open desktop" })).toHaveLength(2)
    expect(screen.getAllByRole("button", { name: "Open desktop" })[0]).toBeEnabled()
  })
  it("tells the sandbox viewer which container the connection has now", async () => {
    const runs = (containerId: string) =>
      putSandboxConnection(
        createSandboxConnectionRow({
          id: "a",
          name: "Sandbox",
          driver: "computer-server",
          config: { provider: "docker", image: "desktop", host: "127.0.0.1", port: 0, containerId },
          now: 1,
        })
      )
    await runs("first")
    const row = target({
      id: "sandbox:a",
      kind: "native",
      readOnly: true,
      bindings: [binding({ id: "selkies", adapter: "cognia-frames", endpoint: null })],
    })
    render(<RemoteDesktopSection host={LOCAL} deps={{ list: async () => [row] }} />)
    await userEvent.click(await screen.findByRole("button", { name: "Open desktop" }))
    expect(await screen.findByRole("region", { name: "Sandbox viewer" })).toHaveTextContent("first")
    await act(async () => {
      await runs("rebuilt")
    })
    await waitFor(() =>
      expect(screen.getByRole("region", { name: "Sandbox viewer" })).toHaveTextContent("rebuilt")
    )
  })
  it("explains an empty list and offers to add one", async () => {
    registerVnc()
    render(<RemoteDesktopSection host={LOCAL} deps={{ list: async () => [] }} />)
    expect(await screen.findByText("No remote desktops yet")).toBeInTheDocument()
    expect(screen.getByText(/bypasses Cognia/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: /Add remote desktop/ }))
    expect(await screen.findByRole("dialog")).toBeInTheDocument()
  })

  it("lists a target's facts and opens it in either mode", async () => {
    registerVnc()
    render(<RemoteDesktopSection host={LOCAL} deps={{ list: async () => [target()] }} />)
    expect(await screen.findByText("Studio")).toBeInTheDocument()
    expect(screen.getByText("nas.local:5900")).toHaveAttribute("title", "Pinned to 192.168.1.20")
    expect(screen.getByText("LAN")).toBeInTheDocument()
    expect(screen.getByText("View-only password")).toBeInTheDocument()
    expect(screen.getByText("Password stored")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "View only" }))
    expect(push).toHaveBeenLastCalledWith("/devices/remote-desktop?target=t1&binding=b1&mode=view")
    await userEvent.click(screen.getByRole("button", { name: /^Open$/ }))
    expect(push).toHaveBeenLastCalledWith(
      "/devices/remote-desktop?target=t1&binding=b1&mode=control"
    )
  })

  it("never offers view-only without a server-enforced view password", async () => {
    registerVnc()
    render(
      <RemoteDesktopSection
        host={LOCAL}
        deps={{
          list: async () => [
            target({
              bindings: [
                binding({
                  viewOnly: false,
                  hasViewCredential: false,
                  endpoint: {
                    host: "8.8.8.8",
                    port: 5900,
                    pinnedIp: "8.8.8.8",
                    class: "public",
                    confirmedAt: 1,
                  },
                }),
              ],
            }),
          ],
        }}
      />
    )
    expect(
      await screen.findByText("Full control only (cannot be made read-only)")
    ).toBeInTheDocument()
    expect(screen.getByText("Internet, unencrypted")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "View only" })).not.toBeInTheDocument()
  })

  it("does not present the providers as missing while the first view is activating them", async () => {
    const gate = Promise.withResolvers<void>()
    mockActivateProviders.mockReturnValueOnce(gate.promise)
    const { unmount } = render(
      <RemoteDesktopSection host={LOCAL} deps={{ list: async () => [target()] }} />
    )
    await waitFor(() => expect(mockActivateProviders).toHaveBeenCalledWith("onView:remote-desktop"))
    expect(mockRetainViews).toHaveBeenCalledWith("onView:remote-desktop")
    expect(await screen.findByText("Loading remote desktop providers…")).toBeInTheDocument()
    expect(screen.queryByText("Provider not installed")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Add remote desktop/ })).toBeDisabled()
    await act(async () => {
      registerVnc()
      gate.resolve()
    })
    expect(await screen.findByRole("button", { name: /^Open$/ })).toBeEnabled()
    expect(mockRetainViews).toHaveBeenCalledTimes(1)
    expect(mockReleaseView).not.toHaveBeenCalled()
    unmount()
    expect(mockReleaseView).toHaveBeenCalledTimes(1)
  })

  it("disables opening when the provider is not installed", async () => {
    render(<RemoteDesktopSection host={LOCAL} deps={{ list: async () => [target()] }} />)
    expect(await screen.findByText("Provider not installed")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /^Open$/ })).toBeDisabled()
  })

  it("deletes after confirmation", async () => {
    registerVnc()
    const remove = jest.fn().mockResolvedValue(undefined)
    const list = jest.fn().mockResolvedValueOnce([target()]).mockResolvedValue([])
    render(<RemoteDesktopSection host={LOCAL} deps={{ list, remove }} />)
    await userEvent.click(await screen.findByRole("button", { name: /Delete/ }))
    expect(await screen.findByText("Delete Studio?")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Delete" }))
    await waitFor(() => expect(remove).toHaveBeenCalledWith(LOCAL, "t1"))
    expect(toastSuccess).toHaveBeenCalledWith("Remote desktop deleted")
  })

  it("maps a Host refusal and retries", async () => {
    const list = jest
      .fn()
      .mockRejectedValueOnce(new Error("remote_desktop_storage_version"))
      .mockResolvedValue([])
    render(<RemoteDesktopSection host={LOCAL} deps={{ list }} />)
    expect(
      await screen.findByText("The remote desktop list was written by a newer version of Cognia.")
    ).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(await screen.findByText("No remote desktops yet")).toBeInTheDocument()
  })
  it("lists a paired Host's targets with its name and opens them through that Host", async () => {
    registerVnc()
    const list = jest.fn().mockResolvedValue([])
    const host = { kind: "remote" as const, hostRef: "h1" }
    const { unmount } = render(
      <RemoteDesktopSection host={host} hostLabel="Studio Mac" deps={{ list }} />
    )
    expect(
      await screen.findByText(/Add a VNC server that Studio Mac can reach/)
    ).toBeInTheDocument()
    expect(list).toHaveBeenCalledWith(host)
    unmount()
    render(
      <RemoteDesktopSection
        host={host}
        hostLabel="Studio Mac"
        deps={{ list: async () => [target()] }}
      />
    )
    await userEvent.click(await screen.findByRole("button", { name: /^Open$/ }))
    expect(push).toHaveBeenLastCalledWith(
      "/devices/remote-desktop?target=t1&binding=b1&mode=control&host=h1"
    )
  })

  it("says the Host must be updated when it does not know the commands", async () => {
    registerVnc()
    render(
      <RemoteDesktopSection
        host={{ kind: "remote", hostRef: "h1" }}
        hostLabel="Studio Mac"
        deps={{ list: jest.fn().mockRejectedValue(new Error("remote_desktop_host_outdated")) }}
      />
    )
    expect(
      await screen.findByText(
        "Studio Mac cannot broker remote desktops yet. Update it to open them from here."
      )
    ).toBeInTheDocument()
  })

  it("disables each phone launch until the same target finishes", async () => {
    registerRemoteDesktopProvider({
      providerId: "cognia-remote-desktop-web-console.guacamole",
      pluginId: "cognia-remote-desktop-web-console",
      firstParty: true,
      definition: {
        id: "guacamole",
        name: "Guacamole",
        integrationMode: "web-console",
        consoleProfile: "guacamole",
      },
    })
    const list = async () =>
      ["a", "b"].map((id) =>
        target({
          id,
          name: id,
          bindings: [
            binding({
              id: "gw",
              providerId: "cognia-remote-desktop-web-console.guacamole",
              access: "web-console",
              adapter: "none",
              viewOnly: false,
              console: { url: `https://gw.lan/${id}`, profile: "guacamole" },
            }),
          ],
        })
      )
    const finishes: (() => void)[] = []
    const launch = jest.fn(
      () =>
        new Promise((resolve) =>
          finishes.push(() =>
            resolve({
              kind: "web-console",
              url: "https://gw.lan/",
              profile: "guacamole",
            })
          )
        )
    )
    const openInAppBrowser = jest.fn(async () => true)
    render(
      <RemoteDesktopSection
        host={LOCAL}
        deps={{ list }}
        launchDeps={{ kind: "phone", launch: launch as never, openInAppBrowser }}
      />
    )
    const [a, b] = await screen.findAllByRole("button", { name: "Open console" })
    await userEvent.click(a)
    expect(a).toBeDisabled()
    expect(b).toBeEnabled()
    await userEvent.click(b)
    expect(a).toBeDisabled()
    expect(b).toBeDisabled()
    finishes[0]!()
    await waitFor(() => expect(a).toBeEnabled())
    expect(b).toBeDisabled()
    finishes[1]!()
    await waitFor(() => expect(b).toBeEnabled())
    expect(openInAppBrowser).toHaveBeenCalledTimes(2)
  })

  it("opens web consoles and RustDesk as provider-managed bindings", async () => {
    registerRemoteDesktopProvider({
      providerId: "cognia-remote-desktop-web-console.guacamole",
      pluginId: "cognia-remote-desktop-web-console",
      firstParty: true,
      definition: {
        id: "guacamole",
        name: "Guacamole",
        integrationMode: "web-console",
        consoleProfile: "guacamole",
      },
    })
    registerRemoteDesktopProvider({
      providerId: "cognia-remote-desktop-rustdesk.rustdesk",
      pluginId: "cognia-remote-desktop-rustdesk",
      firstParty: true,
      definition: {
        id: "rustdesk",
        name: "RustDesk",
        integrationMode: "external-app",
        launcher: "rustdesk",
      },
    })
    const office = target({
      bindings: [
        binding({
          id: "gw",
          providerId: "cognia-remote-desktop-web-console.guacamole",
          access: "web-console",
          adapter: "none",
          viewOnly: false,
          hasControlCredential: false,
          hasViewCredential: false,
          console: { url: "https://gw.lan/#/client/x", profile: "guacamole" },
          endpoint: {
            host: "gw.lan",
            port: 443,
            pinnedIp: "10.0.0.5",
            class: "private",
            confirmedAt: 1,
          },
        }),
        binding({
          id: "rd",
          providerId: "cognia-remote-desktop-rustdesk.rustdesk",
          access: "external-app",
          adapter: "none",
          viewOnly: false,
          hasControlCredential: false,
          hasViewCredential: false,
          endpoint: null,
          launch: { launcher: "rustdesk", peerId: "123456789", server: "rd.lan" },
        }),
      ],
    })
    const launch = jest.fn().mockResolvedValue({
      kind: "external-app",
      launcher: "rustdesk",
      uri: "rustdesk://connection/new/123456789@rd.lan",
    })
    const openAppOnDesktop = jest.fn().mockResolvedValue(undefined)
    render(
      <RemoteDesktopSection
        host={LOCAL}
        deps={{ list: async () => [office] }}
        launchDeps={{ kind: "desktop", launch, openAppOnDesktop }}
      />
    )
    expect(await screen.findByText("gw.lan")).toBeInTheDocument()
    expect(screen.getByText("123456789 on rd.lan")).toBeInTheDocument()
    expect(screen.getAllByText("Permissions managed by the provider")).toHaveLength(2)
    expect(screen.queryByText("View-only password")).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Open console" }))
    expect(push).toHaveBeenLastCalledWith(
      "/devices/remote-desktop?target=t1&binding=gw&mode=control"
    )
    await userEvent.click(screen.getByRole("button", { name: "Open in RustDesk" }))
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        "RustDesk was asked to connect. Cognia cannot tell whether it did."
      )
    )
    expect(openAppOnDesktop).toHaveBeenCalledWith("rustdesk://connection/new/123456789@rd.lan")
  })

  it("explains why a viewer cannot open what the Host withheld", async () => {
    registerRemoteDesktopProvider({
      providerId: "cognia-remote-desktop-rustdesk.rustdesk",
      pluginId: "cognia-remote-desktop-rustdesk",
      firstParty: true,
      definition: {
        id: "rustdesk",
        name: "RustDesk",
        integrationMode: "external-app",
        launcher: "rustdesk",
      },
    })
    const withheld = target({
      bindings: [
        binding({
          providerId: "cognia-remote-desktop-rustdesk.rustdesk",
          access: "external-app",
          adapter: "none",
          endpoint: null,
          launch: { launcher: "rustdesk" },
        }),
      ],
    })
    render(<RemoteDesktopSection host={LOCAL} deps={{ list: async () => [withheld] }} />)
    const open = await screen.findByRole("button", { name: "Open in RustDesk" })
    expect(open).toBeDisabled()
    expect(open).toHaveAttribute("title", expect.stringMatching(/needs control of the Host/))
  })
})
