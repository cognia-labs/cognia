import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { PluginScmAction } from "@cognia/plugin-contract/lib/plugin/api/source-control-api"
import { PluginActionMenu } from "./plugin-action-menu"

const actions: PluginScmAction[] = [
  { id: "edit", label: "Open for edit", on: "file" },
  { id: "revert", label: "Revert", on: "file", destructive: true },
]

describe("PluginActionMenu", () => {
  it("is not there without actions", () => {
    const { container } = render(
      <PluginActionMenu label="a.c" actions={[]} onRun={() => {}} testId="m" />
    )
    expect(container).toBeEmptyDOMElement()
  })

  it("runs the picked action without opening the row it is in", async () => {
    const user = userEvent.setup()
    const onRun = jest.fn()
    const onRow = jest.fn()
    render(
      <div onClick={onRow} onKeyDown={onRow}>
        <PluginActionMenu label="a.c" actions={actions} onRun={onRun} testId="m" />
      </div>
    )
    await user.click(screen.getByRole("button", { name: "Actions for a.c" }))
    await user.click(await screen.findByTestId("m-revert"))
    expect(onRun).toHaveBeenCalledWith(actions[1])
    expect(onRow).not.toHaveBeenCalled()
  })

  it("waits while one runs", () => {
    render(<PluginActionMenu label="a.c" actions={actions} onRun={() => {}} busy testId="m" />)
    expect(screen.getByTestId("m")).toBeDisabled()
  })
})
