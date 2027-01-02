import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { generateBones, paletteFromHue } from "@/lib/pet/bones/generate"
import { PetBindingStyle } from "./pet-binding-style"

const bones = { ...generateBones("acct"), rarity: "epic" as const }
const binding = {
  characterId: "coder",
  species: "owl" as const,
  eyes: "dot" as const,
  bodyType: "round" as const,
  hat: "none" as const,
  palette: paletteFromHue(73),
  updatedAt: "before",
}

function setup() {
  const user = userEvent.setup()
  const save = jest.fn().mockResolvedValue(true)
  render(
    <PetBindingStyle name="Ada" bones={bones} binding={binding} disabled={false} onSave={save} />
  )
  const open = () => user.click(screen.getByRole("button", { name: /style.*Ada/i }))
  const select = async (field: string, name: RegExp) => {
    await user.click(screen.getByRole("combobox", { name: field }))
    await user.click(screen.getByRole("option", { name }))
  }
  return { user, save, open, select }
}

it("compares still vector previews and saves only the four cosmetic overrides", async () => {
  const { open, user, save, select } = setup()
  await open()
  const before = screen.getByRole("img", { name: "Saved style" })
  const after = screen.getByRole("img", { name: "Preview" })
  expect(before.querySelector("[data-eyes=dot]")).toBeInTheDocument()
  expect(after.querySelector("[data-pet-blink=off]")).toBeInTheDocument()
  await select("Eyes", /wink/i)
  await select("Hat", /wizard/i)
  await select("Body shape", /tall/i)
  await select("Palette", /lagoon/i)
  expect(after.querySelector("[data-eyes=wink]")).toBeInTheDocument()
  expect(after.querySelector("[data-hat=wizard]")).toBeInTheDocument()
  expect(after.querySelector("[data-body-type=tall]")).toBeInTheDocument()
  expect(before.querySelector("[data-eyes=dot]")).toBeInTheDocument()
  expect(save).not.toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: /save/i }))
  expect(save).toHaveBeenCalledWith({
    eyes: "wink",
    hat: "wizard",
    bodyType: "tall",
    palette: paletteFromHue(190),
  })
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
})

it("resets each field independently, preserves a custom palette, and discards cancelled drafts", async () => {
  const { open, user, save, select } = setup()
  await open()
  await select("Palette", /default/i)
  await user.click(screen.getByRole("button", { name: /cancel/i }))
  expect(save).not.toHaveBeenCalled()
  await open()
  expect(screen.getByRole("combobox", { name: "Palette" })).toHaveTextContent(/custom/i)
  await select("Hat", /default/i)
  await select("Body shape", /default/i)
  save.mockResolvedValueOnce(false)
  await user.click(screen.getByRole("button", { name: /save/i }))
  expect(screen.getByRole("dialog")).toBeInTheDocument()
  expect(save).toHaveBeenCalledWith({
    eyes: "dot",
    hat: undefined,
    bodyType: undefined,
    palette: binding.palette,
  })
  await select("Eyes", /default/i)
  await select("Palette", /default/i)
  await user.click(screen.getByRole("button", { name: /save/i }))
  expect(save).toHaveBeenLastCalledWith({
    eyes: undefined,
    hat: undefined,
    bodyType: undefined,
    palette: undefined,
  })
})
