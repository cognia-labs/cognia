jest.mock("@/lib/git/commands", () => ({ gitSubmodules: jest.fn() }))
jest.mock("./submodule-card", () => ({
  SubmoduleCard: ({
    submodule,
    onOpened,
  }: {
    submodule: { path: string }
    onOpened: () => void
  }) => <button data-testid={`card-${submodule.path}`} onClick={onOpened} />,
}))

import { act, fireEvent, render, screen } from "@testing-library/react"
import { gitSubmodules } from "@/lib/git/commands"
import { useGitStore } from "@/stores/git/git-store"
import { SubmodulePanel } from "./submodule-panel"

const readMock = jest.mocked(gitSubmodules)
const actions = { updateSubmodules: jest.fn(), stage: jest.fn() }

async function show(open = true, onOpenChange = jest.fn()) {
  render(<SubmodulePanel open={open} onOpenChange={onOpenChange} rootDir="/r" actions={actions} />)
  await act(async () => {})
  return onOpenChange
}

beforeEach(() => {
  act(() => useGitStore.getState().reset())
  readMock.mockReset().mockResolvedValue([])
})

describe("SubmodulePanel", () => {
  it("reads nothing until it is open", async () => {
    await show(false)
    expect(readMock).not.toHaveBeenCalled()
  })

  it("lists each one, and gets out of the way when one is opened", async () => {
    readMock.mockResolvedValue([{ path: "a" }, { path: "b/c" }] as never)
    const onOpenChange = await show()
    expect(screen.getByText("b/c")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("card-a"))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it("says there are none, but not when they could not be read", async () => {
    await show()
    expect(screen.getByText("This repository has no submodules.")).toBeInTheDocument()
  })

  it("shows why they could not be read, and asks again", async () => {
    readMock.mockRejectedValueOnce(new Error("host is away"))
    await show()
    expect(screen.getByText(/host is away/)).toBeInTheDocument()
    expect(screen.queryByText("This repository has no submodules.")).not.toBeInTheDocument()
    await act(async () => void fireEvent.click(screen.getByRole("button", { name: /retry/i })))
    expect(readMock).toHaveBeenCalledTimes(2)
  })

  it("reads them again after the status changed", async () => {
    await show()
    await act(async () =>
      useGitStore.setState({ rootDir: "/r", status: { branch: "main" } as never })
    )
    expect(readMock).toHaveBeenCalledTimes(2)
  })
})
