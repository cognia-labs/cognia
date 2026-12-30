jest.mock("next-intl", () => ({
  useTranslations: (namespace: string) => (key: string) =>
    `${namespace}.${key}` === "common.close" ? "关闭" : key,
}))

import { render, screen } from "@testing-library/react"

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet"
import { CloseLabelProvider } from "./close-label"

const dialog = (
  <Dialog open>
    <DialogContent>
      <DialogTitle>Title</DialogTitle>
      <DialogDescription>Body</DialogDescription>
    </DialogContent>
  </Dialog>
)
const sheet = (
  <Sheet open>
    <SheetContent>
      <SheetTitle>Title</SheetTitle>
      <SheetDescription>Body</SheetDescription>
    </SheetContent>
  </Sheet>
)

test.each([
  ["dialog", dialog],
  ["sheet", sheet],
])("the corner button of a %s is named in the app's language", (_name, ui) => {
  render(<CloseLabelProvider>{ui}</CloseLabelProvider>)
  expect(screen.getByRole("button", { name: "关闭" })).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Close" })).toBeNull()
})

test("a dialog outside any catalog still has a name on its button", () => {
  render(dialog)
  expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument()
})
