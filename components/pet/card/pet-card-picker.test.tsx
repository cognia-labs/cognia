import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { PetCardBridgeError } from "@/lib/pet/card/bridge"

import { PetCardPicker } from "./pet-card-picker"

const options = {
  characters: [
    { characterId: "writer", name: "Writer", avatarColor: "red", avatarEmoji: "✍️" },
    { characterId: "coder", name: "Coder", avatarColor: "blue" },
  ],
}

function requestWith(handlers: Record<string, (body: unknown) => Promise<unknown>>) {
  return jest.fn((kind: string, body: unknown) => handlers[kind]!(body)) as never
}

describe("PetCardPicker", () => {
  it("lists the agents and makes the picked one the pet", async () => {
    const choose = jest.fn(async () => ({ conversationId: "c" }))
    const onPicked = jest.fn()
    render(
      <PetCardPicker
        request={requestWith({ pickerOptions: async () => options, choosePet: choose })}
        onPicked={onPicked}
      />
    )
    fireEvent.click(await screen.findByTestId("pet-card-picker-option-coder"))
    await waitFor(() => expect(onPicked).toHaveBeenCalled())
    expect(choose).toHaveBeenCalledWith({ choice: { characterId: "coder" } })
  })

  it("creates one from the template with the typed name", async () => {
    const choose = jest.fn(async () => ({ conversationId: "c" }))
    render(
      <PetCardPicker
        request={requestWith({ pickerOptions: async () => options, choosePet: choose })}
        onPicked={() => {}}
      />
    )
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Mochi" } })
    fireEvent.click(screen.getByTestId("pet-card-picker-create"))
    await waitFor(() =>
      expect(choose).toHaveBeenCalledWith({ choice: { template: { name: "Mochi" } } })
    )
  })

  it("says so when the list cannot load, and retries", async () => {
    const pickerOptions = jest
      .fn()
      .mockRejectedValueOnce(new PetCardBridgeError("timeout"))
      .mockResolvedValue({ characters: [] })
    render(<PetCardPicker request={requestWith({ pickerOptions })} onPicked={() => {}} />)
    expect(await screen.findByText("Your agents couldn't be loaded.")).toBeInTheDocument()
    fireEvent.click(screen.getByText("Retry"))
    expect(await screen.findByText("You have no agents yet.")).toBeInTheDocument()
  })

  it("shows an error when the pick fails", async () => {
    render(
      <PetCardPicker
        request={requestWith({
          pickerOptions: async () => options,
          choosePet: async () => {
            throw new PetCardBridgeError("failed")
          },
        })}
        onPicked={() => {}}
      />
    )
    fireEvent.click(await screen.findByTestId("pet-card-picker-option-writer"))
    expect(await screen.findByTestId("pet-card-picker-error")).toBeInTheDocument()
  })
})
