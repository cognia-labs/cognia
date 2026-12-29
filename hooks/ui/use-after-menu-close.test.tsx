/**
 * @jest-environment jsdom
 */
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useAfterMenuClose } from "./use-after-menu-close"

function Menu({ action }: { action: (event: Event) => void }) {
  const { afterMenuClose, onCloseAutoFocus } = useAfterMenuClose()
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger>Open</DropdownMenuTrigger>
        <DropdownMenuContent onCloseAutoFocus={onCloseAutoFocus}>
          <DropdownMenuItem onSelect={() => afterMenuClose(action)}>Name it</DropdownMenuItem>
          <DropdownMenuItem>Nothing</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <input aria-label="name" />
    </>
  )
}

const trigger = () => screen.getByRole("button", { name: "Open" })

async function choose(name: string) {
  const user = userEvent.setup()
  await user.click(trigger())
  await user.click(screen.getByRole("menuitem", { name }))
}

it("runs the action once the menu is gone, and lets the focus go back to the trigger", async () => {
  const menuUp: boolean[] = []
  render(<Menu action={() => menuUp.push(screen.queryByRole("menu") !== null)} />)
  await choose("Name it")
  await waitFor(() => expect(menuUp).toEqual([false]))
  await waitFor(() => expect(trigger()).toHaveFocus())
})

it("leaves the focus with an action that keeps it", async () => {
  render(
    <Menu
      action={(event) => {
        event.preventDefault()
        screen.getByLabelText("name").focus()
      }}
    />
  )
  await choose("Name it")
  await waitFor(() => expect(screen.getByLabelText("name")).toHaveFocus())
})

it("runs an action once, not again when the menu next closes", async () => {
  const action = jest.fn()
  render(<Menu action={action} />)
  await choose("Name it")
  await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
  await choose("Nothing")
  await waitFor(() => expect(trigger()).toHaveFocus())
  expect(action).toHaveBeenCalledTimes(1)
})
