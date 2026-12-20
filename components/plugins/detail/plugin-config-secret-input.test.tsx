import { act, fireEvent, render, screen } from "@testing-library/react"
import { useSecretReveal, type SecretRevealGate } from "@/hooks/use-secret-reveal"
import { SecretInput } from "./plugin-config-secret-input"

jest.mock("@/hooks/use-secret-reveal", () => ({ useSecretReveal: jest.fn() }))

it("keeps typed secrets masked until approved and hides them without asking again", () => {
  const reveal = jest.fn<ReturnType<SecretRevealGate>, Parameters<SecretRevealGate>>(
    async () => "blocked"
  )
  jest.mocked(useSecretReveal).mockReturnValue(reveal)
  const onChange = jest.fn()
  render(
    <>
      <label htmlFor="key">Token</label>
      <SecretInput id="key" value="draft" onChange={onChange} />
    </>
  )
  const input = screen.getByLabelText("Token")
  fireEvent.change(input, { target: { value: "new" } })
  expect(onChange).toHaveBeenCalledWith("new")
  fireEvent.click(screen.getByRole("button", { name: "Show value" }))
  expect(input).toHaveAttribute("type", "password")
  act(() => {
    void reveal.mock.calls[0][0]()
  })
  expect(input).toHaveAttribute("type", "text")
  fireEvent.click(screen.getByRole("button", { name: "Hide value" }))
  expect(input).toHaveAttribute("type", "password")
  expect(reveal).toHaveBeenCalledTimes(1)
})
