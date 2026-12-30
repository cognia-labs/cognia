import { useState } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import { reachOfOwner, SELF_OWNER, TokenOwnerField } from "./token-owner-field"

function Field({ missing = false }: { missing?: boolean }) {
  const [owner, setOwner] = useState(SELF_OWNER)
  return (
    <>
      <TokenOwnerField
        value={owner}
        onChange={setOwner}
        legend="Who owns it"
        hint="The resource owner."
        missing={missing}
      />
      <output>{JSON.stringify(reachOfOwner(owner))}</output>
    </>
  )
}

it("asks for a name only for an organization, and leaves the focus alone", () => {
  render(<Field />)
  expect(screen.getByRole("radiogroup")).toHaveAccessibleDescription("The resource owner.")
  expect(screen.getByRole("radio", { name: "Me" })).toBeChecked()
  expect(screen.getByRole("status")).toHaveTextContent('{"kind":"self"}')
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole("radio", { name: "An organization" }))
  const name = screen.getByRole("textbox", { name: "Organization name" })
  expect(name).not.toHaveFocus()
  expect(screen.getByRole("status")).toBeEmptyDOMElement()
  fireEvent.change(name, { target: { value: " acme " } })
  expect(screen.getByRole("status")).toHaveTextContent('{"kind":"owner","owner":"acme"}')
})

it("leads to the name when it was needed and is missing", () => {
  const { rerender } = render(<Field />)
  fireEvent.click(screen.getByRole("radio", { name: "An organization" }))
  rerender(<Field missing />)
  const name = screen.getByRole("textbox", { name: "Organization name" })
  expect(name).toHaveFocus()
  expect(name).toBeInvalid()
  expect(name).toHaveAccessibleDescription(screen.getByRole("alert").textContent!)
})
