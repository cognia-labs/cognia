import { fireEvent, render, screen, waitFor } from "@testing-library/react"

const choosePet = jest.fn()
const createPetFromTemplate = jest.fn()
jest.mock("@/lib/pet/conversation", () => ({
  choosePet: (id: string) => choosePet(id),
  createPetFromTemplate: (name: string, copy: unknown) => createPetFromTemplate(name, copy),
}))

jest.mock("@/components/chat/character-picker", () => ({
  CharacterPicker: ({
    open,
    onPick,
  }: {
    open: boolean
    onPick: (character: { id: string; name: string }) => void
  }) =>
    open ? (
      <button type="button" onClick={() => onPick({ id: "char_writer", name: "Writer" })}>
        pick-writer
      </button>
    ) : null,
}))

const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }))

import { PetPicker } from "./pet-picker"

const READY = { status: "ready", characterId: "c1", conversationId: "s1", created: true }

beforeEach(() => {
  choosePet.mockReset().mockResolvedValue(READY)
  createPetFromTemplate.mockReset().mockResolvedValue(READY)
  toastError.mockReset()
})

describe("PetPicker", () => {
  it("creates a pet from the template with the typed name", async () => {
    const onPicked = jest.fn()
    render(<PetPicker onPicked={onPicked} />)
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Mochi" } })
    fireEvent.click(screen.getByTestId("pet-picker-create"))
    await waitFor(() => expect(onPicked).toHaveBeenCalledWith(READY))
    expect(createPetFromTemplate).toHaveBeenCalledWith("Mochi", {
      defaultName: "Pebble",
      description: "Your desktop pet.",
    })
  })

  it("offers the default name as the placeholder", () => {
    render(<PetPicker />)
    expect(screen.getByLabelText("Name")).toHaveAttribute("placeholder", "Pebble")
  })

  it("makes an existing agent the pet", async () => {
    const onPicked = jest.fn()
    render(<PetPicker onPicked={onPicked} />)
    fireEvent.click(screen.getByTestId("pet-picker-choose"))
    fireEvent.click(screen.getByText("pick-writer"))
    await waitFor(() => expect(onPicked).toHaveBeenCalledWith(READY))
    expect(choosePet).toHaveBeenCalledWith("char_writer")
  })

  it("sets the pet even when nobody listens for the result", async () => {
    render(<PetPicker />)
    fireEvent.click(screen.getByTestId("pet-picker-create"))
    await waitFor(() => expect(createPetFromTemplate).toHaveBeenCalledTimes(1))
  })

  it("holds both paths while one is running", async () => {
    let resolve: (value: unknown) => void = () => {}
    createPetFromTemplate.mockReturnValue(new Promise((r) => (resolve = r)))
    render(<PetPicker />)
    fireEvent.click(screen.getByTestId("pet-picker-create"))
    expect(await screen.findByText("Creating…")).toBeInTheDocument()
    expect(screen.getByTestId("pet-picker-choose")).toBeDisabled()
    resolve(READY)
    await waitFor(() => expect(screen.getByTestId("pet-picker-choose")).toBeEnabled())
  })

  it("says so when the pet cannot be set", async () => {
    choosePet.mockRejectedValue(new Error("gone"))
    const onPicked = jest.fn()
    render(<PetPicker onPicked={onPicked} />)
    fireEvent.click(screen.getByTestId("pet-picker-choose"))
    fireEvent.click(screen.getByText("pick-writer"))
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("The pet could not be set", { description: "gone" })
    )
    expect(onPicked).not.toHaveBeenCalled()
  })
})
