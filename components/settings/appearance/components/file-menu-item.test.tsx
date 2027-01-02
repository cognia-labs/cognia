import { fireEvent, render, screen } from "@testing-library/react"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { FileMenuItem } from "./file-menu-item"

let mockPlatform = "web"
jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => mockPlatform }))

const onFile = jest.fn()
const show = () =>
  render(
    <DropdownMenu open>
      <DropdownMenuTrigger>menu</DropdownMenuTrigger>
      <DropdownMenuContent>
        <FileMenuItem accept=".json" testId="file" onFile={onFile}>
          Import
        </FileMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )

beforeEach(() => {
  mockPlatform = "web"
  onFile.mockClear()
})

it("is a label around the picker, so the tap lands on the input", () => {
  show()
  const item = screen.getByRole("menuitem", { name: /Import/ })
  expect(item.tagName).toBe("LABEL")
  expect(item).toContainElement(screen.getByTestId("file"))
})

it("hands the file over and keeps the menu until then", () => {
  show()
  const input = screen.getByTestId("file")
  fireEvent.click(screen.getByRole("menuitem", { name: /Import/ }))
  expect(input).toBeInTheDocument()
  fireEvent.change(input, { target: { files: [] } })
  expect(onFile).not.toHaveBeenCalled()
  const file = new File(["{}"], "a.json")
  fireEvent.change(input, { target: { files: [file] } })
  expect(onFile).toHaveBeenCalledWith(file)
})

it("filters by type except on a phone, where the filter can hide every file", () => {
  const { unmount } = show()
  expect(screen.getByTestId("file")).toHaveAttribute("accept", ".json")
  unmount()
  mockPlatform = "mobile"
  show()
  expect(screen.getByTestId("file")).not.toHaveAttribute("accept")
})
