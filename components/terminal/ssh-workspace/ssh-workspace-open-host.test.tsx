import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { SshHostProfile } from "@/lib/terminal/ssh-profiles"
import type { RemoteWorkspaceTrust } from "@/lib/terminal/ssh-workspace-trust"
import { requestSshWorkspaceOpen } from "@/lib/terminal/ssh-workspace-open"
import { useSettingsStore } from "@/stores/settings"

const mockPush = jest.fn()
let mockPathname = "/devices"
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => mockPathname,
}))

const mockConnect = jest.fn()
let mockOnConnected: ((sessionId: string) => void) | undefined
jest.mock("@/hooks/terminal/use-ssh-connect", () => ({
  useSshConnect: (options: { onConnected?: (id: string) => void }) => {
    mockOnConnected = options.onConnected
    return { connect: mockConnect, pendingHostId: null, dialog: null }
  },
}))

const mockWrite = jest.fn(async () => {})
jest.mock("@/lib/terminal/session-registry", () => ({
  getLiveSession: (id: string) => (id === "term-1" ? { write: mockWrite } : undefined),
}))

jest.mock("@/components/sftp/remote-file-browser", () => ({
  RemoteFileBrowser: ({
    profileId,
    pick,
  }: {
    profileId: string
    pick?: { onPick: (path: string) => void }
  }) => (
    <button type="button" data-testid="mock-pick" onClick={() => pick?.onPick("/srv/app/./")}>
      {profileId}
    </button>
  ),
}))

const mockToastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => mockToastError(...args) } }))

import { SshWorkspaceOpenHost, type SshWorkspaceOpenHostDeps } from "./ssh-workspace-open-host"

const HOST: SshHostProfile = {
  id: "ssh-1",
  name: "Build box",
  host: "build.example",
  port: 22,
  username: "deploy",
  authMethod: "agent",
} as SshHostProfile

function trust(state: RemoteWorkspaceTrust["state"], error?: string): RemoteWorkspaceTrust {
  return {
    state,
    key: state === "unpinned" ? null : "k",
    fingerprints: [],
    ...(error ? { error } : {}),
  }
}

function makeDeps(patch: Partial<SshWorkspaceOpenHostDeps> = {}): SshWorkspaceOpenHostDeps {
  return {
    unavailable: () => null,
    realpath: jest.fn(async () => "/srv/app"),
    resolveTrust: jest.fn(async () => trust("restricted")),
    trust: jest.fn(async () => trust("trusted")),
    bind: jest.fn(async ({ profileId, remoteRoot }) => ({
      sessionId: "chat-1",
      binding: { kind: "ssh" as const, profileId, remoteRoot },
    })),
    ...patch,
  }
}

beforeEach(() => {
  useSettingsStore.setState({ settings: { terminal: { sshHosts: [HOST] } } } as never)
  mockPush.mockClear()
  mockConnect.mockReset().mockResolvedValue({ kind: "connected", sessionId: "term-1" })
  mockWrite.mockClear()
  mockToastError.mockClear()
  mockPathname = "/devices"
})

function request(input: Parameters<typeof requestSshWorkspaceOpen>[0] = {}) {
  act(() => requestSshWorkspaceOpen(input))
}

describe("SshWorkspaceOpenHost", () => {
  it("runs host → folder → trust prompt → restricted bind, then the chat and a terminal in the folder", async () => {
    const deps = makeDeps()
    render(<SshWorkspaceOpenHost deps={deps} />)
    request()
    expect(await screen.findByText("Open SSH workspace")).toBeInTheDocument()
    expect(screen.getByTestId("ssh-workspace-open-badge")).toHaveTextContent(/Shell-Equivalent/)
    await userEvent.click(screen.getByTestId("ssh-workspace-open-host-ssh-1"))
    await userEvent.click(screen.getByTestId("mock-pick"))

    expect(await screen.findByText("Trust this folder?")).toBeInTheDocument()
    expect(deps.realpath).toHaveBeenCalledWith("ssh-1", "/srv/app/./")
    expect(deps.resolveTrust).toHaveBeenCalledWith(HOST, "/srv/app")
    await userEvent.click(screen.getByTestId("ssh-workspace-open-restricted"))

    await waitFor(() =>
      expect(deps.bind).toHaveBeenCalledWith({
        profileId: "ssh-1",
        remoteRoot: "/srv/app",
        title: "Build box:/srv/app",
      })
    )
    expect(deps.trust).not.toHaveBeenCalled()
    expect(mockPush).toHaveBeenCalledWith("/")
    expect(mockConnect).toHaveBeenCalledWith({ hostId: "ssh-1" })
    act(() => mockOnConnected?.("term-1"))
    expect(mockWrite).toHaveBeenCalledWith("cd '/srv/app'\r")
    await waitFor(() => expect(screen.queryByTestId("ssh-workspace-open-dialog")).toBeNull())
  })

  it("trusts and opens", async () => {
    const deps = makeDeps()
    render(<SshWorkspaceOpenHost deps={deps} />)
    request({ profileId: "ssh-1" })
    await userEvent.click(await screen.findByTestId("mock-pick"))
    await userEvent.click(await screen.findByTestId("ssh-workspace-open-trust"))
    await waitFor(() => expect(deps.trust).toHaveBeenCalledWith(HOST, "/srv/app"))
    await waitFor(() => expect(deps.bind).toHaveBeenCalled())
  })

  it("opens an already trusted folder without asking", async () => {
    const deps = makeDeps({ resolveTrust: jest.fn(async () => trust("trusted")) })
    mockPathname = "/"
    render(<SshWorkspaceOpenHost deps={deps} />)
    request({ profileId: "ssh-1", remoteRoot: "/srv/app" })
    await waitFor(() => expect(deps.bind).toHaveBeenCalled())
    expect(screen.queryByText("Trust this folder?")).toBeNull()
    // Already on the chat pane: no navigation.
    expect(mockPush).not.toHaveBeenCalled()
  })

  it("asks again for a recent folder whose trust no longer holds (a changed host key)", async () => {
    const deps = makeDeps({ resolveTrust: jest.fn(async () => trust("restricted")) })
    render(<SshWorkspaceOpenHost deps={deps} />)
    request({ profileId: "ssh-1", remoteRoot: "/srv/app" })
    expect(await screen.findByText("Trust this folder?")).toBeInTheDocument()
    expect(screen.queryByTestId("mock-pick")).toBeNull()
    expect(deps.bind).not.toHaveBeenCalled()
  })

  it("cannot trust an unpinned server, and says how to pin it", async () => {
    const deps = makeDeps({ resolveTrust: jest.fn(async () => trust("unpinned")) })
    render(<SshWorkspaceOpenHost deps={deps} />)
    request({ profileId: "ssh-1", remoteRoot: "/srv/app" })
    expect(await screen.findByTestId("ssh-workspace-open-trust")).toBeDisabled()
    expect(screen.getByTestId("ssh-workspace-open-cannot-trust")).toHaveTextContent(/pin its key/)
    expect(screen.getByTestId("ssh-workspace-open-restricted")).toBeEnabled()
  })

  it("stays on the prompt when the trust write does not take", async () => {
    const deps = makeDeps({ trust: jest.fn(async () => trust("restricted", "Host refused")) })
    render(<SshWorkspaceOpenHost deps={deps} />)
    request({ profileId: "ssh-1", remoteRoot: "/srv/app" })
    await userEvent.click(await screen.findByTestId("ssh-workspace-open-trust"))
    expect(await screen.findByTestId("ssh-workspace-open-error")).toHaveTextContent("Host refused")
    expect(deps.bind).not.toHaveBeenCalled()
  })

  it("goes back to the folder picker when the folder cannot be resolved", async () => {
    const deps = makeDeps({
      realpath: jest.fn(async () => Promise.reject(new Error("No such file"))),
    })
    render(<SshWorkspaceOpenHost deps={deps} />)
    request({ profileId: "ssh-1", remoteRoot: "/gone" })
    expect(await screen.findByTestId("ssh-workspace-open-error")).toHaveTextContent("No such file")
    expect(screen.getByTestId("mock-pick")).toBeInTheDocument()
  })

  it("refuses off the desktop and while driving another Host, with the reason", () => {
    const deps = makeDeps({ unavailable: () => "remote-host" })
    render(<SshWorkspaceOpenHost deps={deps} />)
    request({ profileId: "ssh-1" })
    expect(mockToastError).toHaveBeenCalledWith(expect.stringMatching(/another Cognia Host/))
    expect(screen.queryByTestId("ssh-workspace-open-dialog")).toBeNull()
  })

  it("lists only this desktop's hosts and points to settings when there are none", async () => {
    useSettingsStore.setState({
      settings: { terminal: { sshHosts: [{ ...HOST, id: "ssh-r", hostScope: "host-2" }] } },
    } as never)
    render(<SshWorkspaceOpenHost deps={makeDeps()} />)
    request()
    expect(await screen.findByTestId("ssh-workspace-open-no-hosts")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Add an SSH host" })).toHaveAttribute(
      "href",
      expect.stringContaining("/settings?section=terminal")
    )
  })

  it("draws an incomplete host disabled", async () => {
    useSettingsStore.setState({
      settings: { terminal: { sshHosts: [{ ...HOST, username: " " }] } },
    } as never)
    render(<SshWorkspaceOpenHost deps={makeDeps()} />)
    request()
    expect(await screen.findByTestId("ssh-workspace-open-host-ssh-1")).toBeDisabled()
  })

  it("says so when the requested host is gone", async () => {
    render(<SshWorkspaceOpenHost deps={makeDeps()} />)
    request({ profileId: "nope" })
    expect(await screen.findByTestId("ssh-workspace-open-error")).toHaveTextContent(
      /no longer exists/
    )
  })

  it("keeps the conversation it bound even when the terminal cannot connect", async () => {
    mockConnect.mockResolvedValue({ kind: "error", message: "refused" })
    const deps = makeDeps({ resolveTrust: jest.fn(async () => trust("trusted")) })
    render(<SshWorkspaceOpenHost deps={deps} />)
    request({ profileId: "ssh-1", remoteRoot: "/srv/app" })
    await waitFor(() => expect(mockConnect).toHaveBeenCalled())
    expect(deps.bind).toHaveBeenCalledTimes(1)
    expect(mockWrite).not.toHaveBeenCalled()
  })
})
