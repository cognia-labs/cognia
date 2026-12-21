import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

import { PetCardComposer } from "./pet-card-composer"

const setup = (overrides: Partial<Parameters<typeof PetCardComposer>[0]> = {}) => {
  const onSend = jest.fn(async () => true)
  const onStop = jest.fn()
  render(
    <PetCardComposer
      onSend={onSend}
      onStop={onStop}
      running={false}
      petName="Pebble"
      {...overrides}
    />
  )
  return {
    onSend,
    onStop,
    input: screen.getByTestId("pet-card-composer-input") as HTMLTextAreaElement,
  }
}

describe("PetCardComposer", () => {
  it("sends on Enter and clears the draft", async () => {
    const { onSend, input } = setup()
    expect(input).toHaveAttribute("placeholder", "Message Pebble")
    fireEvent.change(input, { target: { value: "hello" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("hello"))
    expect(input.value).toBe("")
  })

  it("breaks the line on Shift+Enter and never sends while composing", () => {
    const { onSend, input } = setup()
    fireEvent.change(input, { target: { value: "hello" } })
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true })
    fireEvent.keyDown(input, { key: "Enter", isComposing: true })
    expect(onSend).not.toHaveBeenCalled()
  })

  it("puts the words back when the main window refused them", async () => {
    const onSend = jest.fn(async () => false)
    const { input } = setup({ onSend })
    fireEvent.change(input, { target: { value: "hello" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("pet-card-send"))
    })
    await waitFor(() => expect(input.value).toBe("hello"))
  })

  it("offers Stop while a turn runs, and an empty draft cannot be sent", () => {
    const { onStop } = setup({ running: true })
    expect(screen.getByTestId("pet-card-send")).toBeDisabled()
    expect(screen.getByTestId("pet-card-send")).toHaveAttribute("aria-label", "Send as a follow-up")
    fireEvent.click(screen.getByTestId("pet-card-stop"))
    expect(onStop).toHaveBeenCalled()
  })

  it("offers no Stop when idle", () => {
    setup()
    expect(screen.queryByTestId("pet-card-stop")).toBeNull()
  })

  it("takes focus when it mounts and each time the card comes on screen", () => {
    const onSend = jest.fn(async () => true)
    const { rerender } = render(
      <PetCardComposer
        onSend={onSend}
        onStop={jest.fn()}
        running={false}
        petName="Pebble"
        focusRequest={0}
      />
    )
    const input = screen.getByTestId("pet-card-composer-input")
    expect(input).toHaveFocus()
    input.blur()
    expect(input).not.toHaveFocus()
    rerender(
      <PetCardComposer
        onSend={onSend}
        onStop={jest.fn()}
        running={false}
        petName="Pebble"
        focusRequest={1}
      />
    )
    expect(input).toHaveFocus()
  })
})
