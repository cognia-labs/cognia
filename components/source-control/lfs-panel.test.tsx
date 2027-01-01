jest.mock("@/lib/git/commands", () => ({ gitLfsStatus: jest.fn() }))

import { act, fireEvent, render, screen } from "@testing-library/react"
import { gitLfsStatus } from "@/lib/git/commands"
import { useGitStore } from "@/stores/git/git-store"
import type { GitLfsStatus } from "@cognia/plugin-contract/types/git/index"
import { LfsPanel } from "./lfs-panel"

const statusMock = jest.mocked(gitLfsStatus)

const status = (extra: Partial<GitLfsStatus> = {}): GitLfsStatus => ({
  client: "3.7.0",
  filtersConfigured: true,
  total: 3,
  absent: 2,
  absentBytes: 3072,
  files: [
    { path: "a.psd", size: 2048, state: "missing" },
    { path: "b.psd", size: 1024, state: "notCheckedOut" },
    { path: "c.psd", size: 512, state: "present" },
  ],
  ...extra,
})

async function show(can: (command: string) => boolean = () => true) {
  const actions = {
    can: jest.fn(can) as never,
    lfsInstall: jest.fn(async () => null),
    lfsPull: jest.fn(async () => null),
  }
  render(<LfsPanel open onOpenChange={() => {}} rootDir="/r" actions={actions} />)
  await act(async () => {})
  return actions
}

const click = (element: HTMLElement) => act(async () => void fireEvent.click(element))

beforeEach(() => {
  act(() => useGitStore.getState().reset())
  statusMock.mockReset().mockResolvedValue(status())
})

describe("LfsPanel", () => {
  it("says how much is missing, and downloads all of it or one file", async () => {
    const actions = await show()
    expect(screen.getByText(/2 of 3 files not on this machine \(3.0 KB\)/)).toBeInTheDocument()
    await click(screen.getByRole("button", { name: "Download b.psd" }))
    expect(actions.lfsPull).toHaveBeenLastCalledWith(["b.psd"])
    await click(screen.getByTestId("lfs-download-all"))
    expect(actions.lfsPull).toHaveBeenLastCalledWith(undefined)
    // A download changes no row of the status, so it is asked for again here.
    expect(statusMock).toHaveBeenCalledTimes(3)
  })

  it("tells a file that was never downloaded from one that only is not in the tree", async () => {
    await show()
    expect(screen.getByTestId("lfs-file-a.psd")).toHaveTextContent("Not downloaded")
    expect(screen.getByTestId("lfs-file-b.psd")).toHaveTextContent("Downloaded, not checked out")
    expect(screen.queryByRole("button", { name: "Download c.psd" })).not.toBeInTheDocument()
  })

  it("names the missing client as the reason, and where to get it", async () => {
    statusMock.mockResolvedValue(status({ client: null, filtersConfigured: false }))
    await show()
    expect(screen.getByTestId("lfs-no-client")).toHaveTextContent(/not installed/)
    expect(screen.getByRole("link", { name: /git-lfs\.com/ })).toHaveAttribute(
      "href",
      "https://git-lfs.com"
    )
    expect(screen.queryByTestId("lfs-install")).not.toBeInTheDocument()
    expect(screen.getByTestId("lfs-download-all")).toBeDisabled()
  })

  it("sets the client up where the repository is not", async () => {
    statusMock.mockResolvedValue(status({ filtersConfigured: false }))
    const actions = await show()
    await click(screen.getByTestId("lfs-install"))
    expect(actions.lfsInstall).toHaveBeenCalled()
    expect(statusMock).toHaveBeenCalledTimes(2)
  })

  it("has nothing to offer when everything is here or nothing is kept", async () => {
    statusMock.mockResolvedValue(status({ absent: 0, absentBytes: 0, files: [], total: 120 }))
    await show()
    expect(screen.queryByTestId("lfs-download-all")).not.toBeInTheDocument()
    expect(screen.getByText("and 120 more")).toBeInTheDocument()
  })

  it("says so for a repository without large files", async () => {
    statusMock.mockResolvedValue(status({ total: 0, absent: 0, files: [] }))
    await show()
    expect(screen.getByText("Git LFS keeps no files in this repository.")).toBeInTheDocument()
  })

  it("keeps every write off where it is not available", async () => {
    statusMock.mockResolvedValue(status({ filtersConfigured: false }))
    await show((command) => command === "git_lfs_status")
    expect(screen.getByTestId("lfs-install")).toBeDisabled()
    expect(screen.getByTestId("lfs-download-all")).toBeDisabled()
  })

  it("shows why it could not be read", async () => {
    statusMock.mockRejectedValue(new Error("host is away"))
    await show()
    expect(screen.getByText(/host is away/)).toBeInTheDocument()
  })
})
