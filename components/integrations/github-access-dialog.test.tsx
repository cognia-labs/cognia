import { act, fireEvent, render, screen } from "@testing-library/react"
import { GithubAccessDialog, type GithubAccessDialogProps } from "./github-access-dialog"

const onAllow = jest.fn(async () => {})
const onClose = jest.fn()
const show = (props: Partial<GithubAccessDialogProps> = {}) =>
  render(
    <GithubAccessDialog
      plugin="GitHub"
      account="octo"
      access="read"
      asked="write"
      writes={["Create issue", "Open pull request"]}
      destructive={["Merge pull request"]}
      onClose={onClose}
      onAllow={onAllow}
      {...props}
    />
  )
const writes = () => screen.getByRole("checkbox", { name: /^Write: 2 actions/ })
const forever = () => screen.getByRole("checkbox", { name: /^Cannot be undone/ })
const allow = () => act(async () => fireEvent.click(screen.getByRole("button", { name: "Allow" })))
beforeEach(() => jest.clearAllMocks())

it("names the actions and allows writing without the ones that cannot be undone", async () => {
  show()
  expect(screen.getByRole("dialog", { name: "Let GitHub write as octo?" })).toBeInTheDocument()
  expect(writes()).toHaveAccessibleDescription("Create issue, Open pull request")
  expect(forever()).not.toBeChecked()
  await allow()
  expect(onAllow).toHaveBeenCalledWith("write")
})

it("takes the ones that cannot be undone together with ordinary writes", async () => {
  show({ asked: "full" })
  expect(forever()).toBeChecked()
  expect(writes()).toBeChecked()
  expect(writes()).toBeDisabled()
  await allow()
  expect(onAllow).toHaveBeenCalledWith("full")
})

it("has nothing to allow once nothing is ticked", () => {
  show()
  fireEvent.click(writes())
  expect(screen.getByRole("button", { name: "Allow" })).toBeDisabled()
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
  expect(onClose).toHaveBeenCalled()
})
