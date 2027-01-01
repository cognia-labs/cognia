jest.mock("@/lib/git/commands", () => ({ gitLfsStatus: jest.fn() }))

import { act, fireEvent, render, screen } from "@testing-library/react"
import { gitLfsStatus } from "@/lib/git/commands"
import type { GitLfsFileState, GitLfsStatus } from "@cognia/plugin-contract/types/git/index"
import { LfsNotice } from "./lfs-notice"

const statusMock = jest.mocked(gitLfsStatus)

const statusWith = (state: GitLfsFileState, extra: Partial<GitLfsStatus> = {}): GitLfsStatus => ({
  client: "3.7.0",
  filtersConfigured: true,
  total: 1,
  absent: 1,
  absentBytes: 4096,
  files: [{ path: "a.psd", size: 4096, state }],
  ...extra,
})

async function show(
  change: { before: number | null; after: number | null } = { before: 1024, after: 4096 },
  can?: (command: string) => boolean
) {
  const lfsPull = jest.fn(async () => null)
  render(
    <LfsNotice
      rootDir="/r"
      path="a.psd"
      change={change}
      actions={{ lfsPull, ...(can ? { can } : {}) }}
    />
  )
  await act(async () => {})
  return lfsPull
}

beforeEach(() => statusMock.mockReset().mockResolvedValue(statusWith("present")))

describe("LfsNotice", () => {
  it("says what the pointer's lines mean for the real file", async () => {
    await show()
    expect(screen.getByTestId("lfs-notice")).toHaveTextContent(/1.0 KB before, 4.0 KB now/)
    expect(screen.queryByTestId("lfs-notice-download")).not.toBeInTheDocument()
  })

  it.each([
    [{ before: null, after: 4096 }, /4.0 KB\. Below/],
    [{ before: 4096, after: null }, /was removed/],
  ])("tells a new file from a removed one: %o", async (change, text) => {
    await show(change)
    expect(screen.getByTestId("lfs-notice")).toHaveTextContent(text)
  })

  it("offers the download of this file when it is not here", async () => {
    statusMock.mockResolvedValue(statusWith("missing"))
    const lfsPull = await show()
    expect(screen.getByTestId("lfs-notice")).toHaveTextContent(/not on this machine/)
    fireEvent.click(screen.getByTestId("lfs-notice-download"))
    expect(lfsPull).toHaveBeenCalledWith(["a.psd"])
  })

  it("offers no download without a client to do it", async () => {
    statusMock.mockResolvedValue(statusWith("missing", { client: null }))
    await show()
    expect(screen.getByTestId("lfs-notice")).toHaveTextContent(/not on this machine/)
    expect(screen.queryByTestId("lfs-notice-download")).not.toBeInTheDocument()
  })

  it("stays useful where the state cannot be read", async () => {
    await show(undefined, (command) => command !== "git_lfs_status")
    expect(statusMock).not.toHaveBeenCalled()
    expect(screen.getByTestId("lfs-notice")).toHaveTextContent(/kept by Git LFS/)
  })
})
