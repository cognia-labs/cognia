import { act, fireEvent, render, screen } from "@testing-library/react"
import { useGitStore } from "@/stores/git/git-store"
import type { GitSubmodule } from "@cognia/plugin-contract/types/git/index"
import { SubmoduleCard } from "./submodule-card"

const A = "a".repeat(40)
const B = "b".repeat(40)

const submodule = (extra: Partial<GitSubmodule> = {}): GitSubmodule => ({
  name: "lib",
  path: "vendor/lib",
  url: "https://example.com/lib.git",
  urlChanged: false,
  initialized: true,
  recordedOid: A,
  stagedOid: A,
  checkedOutOid: A,
  branch: null,
  changedFiles: 0,
  pointer: null,
  ...extra,
})

const moved = submodule({
  checkedOutOid: B,
  pointer: {
    ahead: 2,
    behind: 0,
    commits: [
      { oid: B, summary: "newest inside" },
      { oid: "c".repeat(40), summary: "older inside" },
    ],
    unknown: false,
  },
})

function show(
  value: GitSubmodule,
  extra: { can?: (command: string) => boolean; onOpened?: () => void } = {}
) {
  const actions = {
    updateSubmodules: jest.fn(async () => null),
    stage: jest.fn(async () => null),
    ...(extra.can ? { can: extra.can } : {}),
  }
  render(
    <SubmoduleCard rootDir="/r" submodule={value} actions={actions} onOpened={extra.onOpened} />
  )
  return actions
}

beforeEach(() => act(() => useGitStore.getState().reset()))

describe("SubmoduleCard", () => {
  it("has nothing to update or stage while it is where the parent records it", () => {
    show(submodule())
    expect(screen.getByText(/aaaaaaa/)).toBeInTheDocument()
    expect(screen.queryByTestId("submodule-stage")).not.toBeInTheDocument()
    expect(screen.queryByTestId("submodule-update-recorded")).not.toBeInTheDocument()
    expect(screen.queryByTestId("submodule-edited")).not.toBeInTheDocument()
  })

  it("shows the commits the parent would take, before they are staged", () => {
    const actions = show(moved)
    expect(screen.getByTestId("submodule-pointer")).toHaveTextContent("newest inside")
    expect(screen.getByTestId("submodule-pointer")).toHaveTextContent("older inside")
    fireEvent.click(screen.getByTestId("submodule-stage"))
    expect(actions.stage).toHaveBeenCalledWith(["vendor/lib"])
    fireEvent.click(screen.getByTestId("submodule-update-recorded"))
    expect(actions.updateSubmodules).toHaveBeenCalledWith(["vendor/lib"], "recorded", {
      syncUrl: false,
    })
  })

  it("says edits inside apart from another commit: staging here does not take them", () => {
    show(submodule({ changedFiles: 3 }))
    expect(screen.getByTestId("submodule-edited")).toHaveTextContent("3")
    expect(screen.queryByTestId("submodule-stage")).not.toBeInTheDocument()
  })

  it("does not guess when one of the two commits is not here", () => {
    show({ ...moved, pointer: { ahead: 0, behind: 0, commits: [], unknown: true } })
    expect(screen.getByTestId("submodule-pointer")).toHaveTextContent(/cannot be compared/)
  })

  it("checks out one that has no checkout, and offers nothing that needs one", () => {
    const actions = show(submodule({ initialized: false, checkedOutOid: null }))
    expect(screen.queryByTestId("submodule-open")).not.toBeInTheDocument()
    expect(screen.queryByTestId("submodule-update-latest")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("submodule-update-recorded"))
    expect(actions.updateSubmodules).toHaveBeenCalledWith(["vendor/lib"], "recorded", {
      syncUrl: false,
    })
  })

  it("takes over a changed address only when asked", () => {
    const actions = show(submodule({ urlChanged: true }))
    expect(screen.getByText(/example\.com\/lib\.git/)).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("submodule-sync-url"))
    expect(actions.updateSubmodules).toHaveBeenCalledWith(["vendor/lib"], "recorded", {
      syncUrl: true,
    })
  })

  it("opens as the repository it is", () => {
    const onOpened = jest.fn()
    show(submodule(), { onOpened })
    fireEvent.click(screen.getByTestId("submodule-open"))
    expect(useGitStore.getState().rootDir).toBe("/r/vendor/lib")
    expect(onOpened).toHaveBeenCalled()
  })

  it("waits while an update runs in this repository, not in another one", () => {
    show(moved)
    let finish = () => {}
    act(() => void (finish = useGitStore.getState().beginOp("submodule", "/other")))
    expect(screen.getByTestId("submodule-update-latest")).toBeEnabled()
    act(() => finish())
    act(() => void (finish = useGitStore.getState().beginOp("submodule", "/r")))
    expect(screen.getByTestId("submodule-update-latest")).toBeDisabled()
    expect(screen.getByTestId("submodule-stage")).toBeDisabled()
    act(() => finish())
  })

  it("shows the state but updates nothing where updates are not available", () => {
    show(moved, { can: (command) => command !== "git_submodule_update" })
    expect(screen.getByTestId("submodule-update-latest")).toBeDisabled()
    expect(screen.getByTestId("submodule-update-recorded")).toBeDisabled()
    expect(screen.getByTestId("submodule-stage")).toBeEnabled()
  })
})
