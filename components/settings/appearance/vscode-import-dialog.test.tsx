import { fireEvent, render, screen } from "@testing-library/react"
import { VscodeImportDialog } from "./vscode-import-dialog"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("./vscode-import-form", () => ({
  VscodeImportForm: ({ target, onComplete }: { target?: string; onComplete?: () => void }) => (
    <button onClick={onComplete}>{`import for ${target}`}</button>
  ),
}))

it("imports for the mode being chosen for, and closes when done", () => {
  const onOpenChange = jest.fn()
  render(<VscodeImportDialog open onOpenChange={onOpenChange} target="dark" />)
  expect(screen.getByRole("dialog", { name: "title" })).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "import for dark" }))
  expect(onOpenChange).toHaveBeenCalledWith(false)
})
