import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useState } from "react"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { useReturnFocus } from "./use-return-focus"

function Question({ onClose }: { onClose: () => void }) {
  useReturnFocus()
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent aria-describedby={undefined}>
        <DialogTitle>Question</DialogTitle>
      </DialogContent>
    </Dialog>
  )
}

function Page({ inMenu, onClosed }: { inMenu?: boolean; onClosed?: () => void }) {
  const [open, setOpen] = useState(false)
  const [menu, setMenu] = useState(inMenu)
  return (
    <>
      <button id="opener" onClick={() => (inMenu ? setMenu(true) : setOpen(true))}>
        opener
      </button>
      <button>other</button>
      {menu && (
        <div role="menu" aria-labelledby="opener">
          <button
            role="menuitem"
            onClick={() => {
              setMenu(false)
              setOpen(true)
            }}
          >
            ask
          </button>
        </div>
      )}
      {open && (
        <Question
          onClose={() => {
            setOpen(false)
            onClosed?.()
          }}
        />
      )}
    </>
  )
}

const openFrom = async (control: HTMLElement) => {
  control.focus()
  fireEvent.click(control)
  await waitFor(() =>
    expect(screen.getByRole("dialog")).toContainElement(document.activeElement as HTMLElement)
  )
}
const close = () =>
  act(async () => fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" }))

it("goes back to what opened the dialog", async () => {
  render(<Page />)
  await openFrom(screen.getByText("opener"))
  await close()
  await waitFor(() => expect(screen.getByText("opener")).toHaveFocus())
})

it("goes back to the button of the menu the dialog was chosen from", async () => {
  render(<Page inMenu />)
  await openFrom(screen.getByRole("menuitem"))
  await close()
  await waitFor(() => expect(screen.getByText("opener")).toHaveFocus())
})

it("leaves it where the page has put it meanwhile", async () => {
  render(<Page onClosed={() => queueMicrotask(() => screen.getByText("other").focus())} />)
  await openFrom(screen.getByText("opener"))
  await close()
  await act(() => new Promise((resolve) => setTimeout(resolve, 5)))
  expect(screen.getByText("other")).toHaveFocus()
})
