/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))
const push = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: jest.fn() }),
}))

import { fireEvent, render, screen, waitFor } from "@testing-library/react"

import { JoinInvitationForm } from "./join-invitation-form"

const TOKEN = "Qm9uam91ciBsZSBtb25kZSwgamUgc3VpcyB1biB0b2tlbg"

beforeEach(() => {
  push.mockReset()
})

function typeAndSubmit(value: string) {
  fireEvent.change(screen.getByTestId("join-invitation-input"), { target: { value } })
  fireEvent.submit(screen.getByTestId("join-invitation-form"))
}

describe("JoinInvitationForm (F41)", () => {
  it.each([
    ["the web link", `https://collab.example.com/invite?token=${TOKEN}`],
    ["the app link", `cognia://invite?token=${TOKEN}`],
    ["the bare token", `  ${TOKEN} `],
  ])("lands %s on /invite, the page a tapped link opens", (_label, value) => {
    render(<JoinInvitationForm />)
    typeAndSubmit(value)
    expect(push).toHaveBeenCalledWith(`/invite?token=${TOKEN}`)
    expect(screen.queryByTestId("join-invitation-error")).not.toBeInTheDocument()
  })

  it("refuses something that holds no invitation, and clears the refusal on the next edit", () => {
    render(<JoinInvitationForm />)
    typeAndSubmit("https://example.com/somewhere-else")
    expect(push).not.toHaveBeenCalled()
    expect(screen.getByTestId("join-invitation-error")).toHaveTextContent("invalid")
    expect(screen.getByTestId("join-invitation-input")).toHaveAttribute("aria-invalid", "true")

    fireEvent.change(screen.getByTestId("join-invitation-input"), { target: { value: "x" } })
    expect(screen.queryByTestId("join-invitation-error")).not.toBeInTheDocument()
  })

  it("cannot submit an empty field", () => {
    render(<JoinInvitationForm />)
    expect(screen.getByTestId("join-invitation-submit")).toBeDisabled()
  })

  it("goes straight on from a clipboard that holds an invitation", async () => {
    render(<JoinInvitationForm readClipboard={async () => `cognia://invite?token=${TOKEN}`} />)
    fireEvent.click(screen.getByTestId("join-invitation-paste"))
    await waitFor(() => expect(push).toHaveBeenCalledWith(`/invite?token=${TOKEN}`))
    expect(screen.getByTestId("join-invitation-input")).toHaveValue(`cognia://invite?token=${TOKEN}`)
  })

  it("shows what was pasted and says when it is not an invitation", async () => {
    render(<JoinInvitationForm readClipboard={async () => "hello there"} />)
    fireEvent.click(screen.getByTestId("join-invitation-paste"))
    expect(await screen.findByTestId("join-invitation-error")).toHaveTextContent("invalid")
    expect(screen.getByTestId("join-invitation-input")).toHaveValue("hello there")
    expect(push).not.toHaveBeenCalled()
  })

  it("says when the clipboard cannot be read", async () => {
    render(
      <JoinInvitationForm
        readClipboard={async () => {
          throw new Error("NotAllowedError")
        }}
      />
    )
    fireEvent.click(screen.getByTestId("join-invitation-paste"))
    expect(await screen.findByTestId("join-invitation-error")).toHaveTextContent("pasteFailed")
  })
})
