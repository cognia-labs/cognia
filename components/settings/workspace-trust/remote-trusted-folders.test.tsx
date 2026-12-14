/**
 * @jest-environment jsdom
 */
import { act, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const mockTrustListeners = new Set<() => void>()
jest.mock("@/lib/workspace/remote-trust", () => ({
  ...jest.requireActual("@/lib/workspace/remote-trust"),
  onRemoteTrustChange: (listener: () => void) => {
    mockTrustListeners.add(listener)
    return () => mockTrustListeners.delete(listener)
  },
}))

import { remoteTrustKey } from "@/lib/workspace/remote-trust"
import { useSettingsStore } from "@/stores/settings"

import { RemoteTrustedFolders, type RemoteTrustedFoldersDeps } from "./remote-trusted-folders"

const KEY = remoteTrustKey({
  profileId: "ssh-1",
  hostKeyFingerprints: ["SHA256:abcdefghijklmnopqrstuvwxyz"],
  remoteRoot: "/srv/app",
})
const GONE = remoteTrustKey({
  profileId: "ssh-9",
  hostKeyFingerprints: ["SHA256:zzz"],
  remoteRoot: "/data",
})

function deps(remotes: string[], patch: Partial<RemoteTrustedFoldersDeps> = {}) {
  let current = [...remotes]
  return {
    list: jest.fn(async () => ({ remotes: current })),
    revoke: jest.fn(async (key: string) => {
      current = current.filter((entry) => entry !== key)
    }),
    ...patch,
  }
}

beforeEach(() => {
  mockTrustListeners.clear()
  useSettingsStore.setState({
    settings: {
      terminal: {
        sshHosts: [{ id: "ssh-1", name: "Build box", host: "b", port: 22, username: "u" }],
      },
    },
  } as never)
})

describe("RemoteTrustedFolders", () => {
  it("lists each trusted remote folder by host name, with its pinned key, and revokes it", async () => {
    const d = deps([KEY, GONE])
    render(<RemoteTrustedFolders deps={d} />)
    const rows = await screen.findAllByTestId("workspace-trust-remote-entry")
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent("Build box:/srv/app")
    expect(rows[0]).toHaveTextContent("Host key abcdefghijkl…")
    // A host removed from settings: the entry is still in the file, and says so.
    expect(rows[1]).toHaveTextContent("ssh-9:/data")
    expect(rows[1]).toHaveTextContent("saved host removed")

    await userEvent.click(screen.getByRole("button", { name: "Stop trusting Build box:/srv/app" }))
    expect(d.revoke).toHaveBeenCalledWith(KEY)
    await waitFor(() =>
      expect(screen.getAllByTestId("workspace-trust-remote-entry")).toHaveLength(1)
    )
  })

  it("says when none is trusted, and re-reads when trust changes elsewhere", async () => {
    const d = deps([])
    render(<RemoteTrustedFolders deps={d} />)
    expect(await screen.findByText("No folder on an SSH machine is trusted.")).toBeInTheDocument()
    ;(d.list as jest.Mock).mockResolvedValueOnce({ remotes: [KEY] })
    act(() => {
      for (const listener of [...mockTrustListeners]) listener()
    })
    expect(await screen.findByTestId("workspace-trust-remote-entry")).toBeInTheDocument()
  })

  it("names an unreadable trust file", async () => {
    render(
      <RemoteTrustedFolders
        deps={deps([], { list: jest.fn(async () => Promise.reject(new Error("no Host"))) })}
      />
    )
    expect(await screen.findByTestId("workspace-trust-remote-unavailable")).toHaveTextContent(
      "no Host"
    )
  })

  it("takes no change while the file is broken, and shows a failed revoke", async () => {
    const broken = deps([KEY], {
      list: jest.fn(async () => ({ remotes: [KEY], error: "bad json" })),
    })
    const { unmount } = render(<RemoteTrustedFolders deps={broken} />)
    expect(await screen.findByRole("button", { name: /Stop trusting/ })).toBeDisabled()
    unmount()

    const failing = deps([KEY], {
      revoke: jest.fn(async () => Promise.reject(new Error("denied"))),
    })
    render(<RemoteTrustedFolders deps={failing} />)
    await userEvent.click(await screen.findByRole("button", { name: /Stop trusting/ }))
    expect(await screen.findByRole("alert")).toHaveTextContent("denied")
  })
})
