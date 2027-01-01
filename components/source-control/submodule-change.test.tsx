jest.mock("@/lib/git/commands", () => ({ gitSubmodules: jest.fn() }))
jest.mock("./submodule-card", () => ({
  SubmoduleCard: ({ submodule }: { submodule: { path: string } }) => (
    <div data-testid={`card-${submodule.path}`} />
  ),
}))

import { act, render, screen } from "@testing-library/react"
import { gitSubmodules } from "@/lib/git/commands"
import { SubmoduleChange } from "./submodule-change"

const readMock = jest.mocked(gitSubmodules)
const actions = { updateSubmodules: jest.fn(), stage: jest.fn() }

async function show(path: string) {
  render(
    <SubmoduleChange
      rootDir="/r"
      path={path}
      actions={actions}
      leading={<button data-testid="leading" />}
    />
  )
  await act(async () => {})
}

beforeEach(() => readMock.mockReset().mockResolvedValue([{ path: "vendor/lib" }] as never))

describe("SubmoduleChange", () => {
  it("shows the submodule the row stands for, under the pane's own controls", async () => {
    await show("vendor/lib")
    expect(screen.getByTestId("card-vendor/lib")).toBeInTheDocument()
    expect(screen.getByTestId("leading")).toBeInTheDocument()
  })

  it("says it is gone rather than stay empty", async () => {
    await show("old/lib")
    expect(screen.getByText(/not in the repository any more/)).toBeInTheDocument()
  })

  it("shows why it could not be read", async () => {
    readMock.mockRejectedValue(new Error("host is away"))
    await show("vendor/lib")
    expect(screen.getByText(/host is away/)).toBeInTheDocument()
    expect(screen.queryByText(/not in the repository any more/)).not.toBeInTheDocument()
  })
})
