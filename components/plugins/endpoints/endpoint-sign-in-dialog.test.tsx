import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import type { EndpointSignIn, SignInStep } from "@/hooks/plugins/use-endpoint-sign-in"

const mockSignIn = {
  start: jest.fn(),
  paste: jest.fn(),
  reopen: jest.fn(),
}
let mockState: SignInStep = { step: "ready" }
let mockWaiting: EndpointSignIn["approval"]["waiting"] = null
jest.mock("@/hooks/plugins/use-endpoint-sign-in", () => ({
  useEndpointSignIn: () => ({
    state: mockState,
    approval: { busy: false, waiting: mockWaiting, run: jest.fn() },
    ...mockSignIn,
  }),
}))

import { EndpointSignInDialog } from "./endpoint-sign-in-dialog"

const onClose = jest.fn()
const show = (state: SignInStep) => {
  mockState = state
  return render(
    <EndpointSignInDialog
      host="h"
      hostLabel="Studio"
      endpoint={{ pluginId: "demo", endpointId: "e1", label: "T3 Code", pluginName: "Demo" }}
      onClose={onClose}
    />
  )
}
const press = (name: string) => userEvent.click(screen.getByRole("button", { name }))
const browser = { step: "browser", authorizationUrl: "https://id.test" } as const

beforeEach(() => {
  jest.clearAllMocks()
  mockWaiting = null
})

it("says where the sign-in is kept before the browser opens", async () => {
  show({ step: "ready" })
  expect(screen.getByText(/kept on Studio. The Demo plugin never sees it/)).toBeInTheDocument()
  await press("Open the browser")
  expect(mockSignIn.start).toHaveBeenCalled()
  await press("Later")
  expect(onClose).toHaveBeenCalledWith(false)
})

it("waits for the browser and can open it again", async () => {
  show({ ...browser, paste: false })
  expect(screen.getByRole("status")).toHaveTextContent("Finish the sign-in in your browser")
  await press("Open the browser again")
  expect(mockSignIn.reopen).toHaveBeenCalled()
})

it("takes the address of the last page, and says when it is another one", async () => {
  show({ ...browser, paste: true })
  mockSignIn.paste.mockReturnValueOnce(false)
  const field = screen.getByLabelText("Address of the last page")
  await userEvent.type(field, "nonsense")
  await press("Finish sign-in")
  expect(screen.getByRole("alert")).toHaveTextContent("not the address of the last page")
  mockSignIn.paste.mockReturnValueOnce(true)
  await userEvent.type(field, "!")
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  await press("Finish sign-in")
  expect(mockSignIn.paste).toHaveBeenLastCalledWith("nonsense!")
})

it.each([
  ["refused", /refused in the browser/],
  ["expired", /not finished in time/],
  ["gone", /no longer there/],
  ["failed", /The log of Studio has the reason/],
  ["unanswered", /did not answer/],
] as const)("says why it did not work: %s", async (problem, text) => {
  show({ step: "problem", problem })
  expect(screen.getByRole("alert")).toHaveTextContent(text)
  await press("Try again")
  expect(mockSignIn.start).toHaveBeenCalled()
})

it("shows the approval instead of a spinner, and tells the caller when it is done", async () => {
  mockWaiting = { code: "K7Q2", again: jest.fn() }
  const { unmount } = show({ step: "starting" })
  expect(screen.getByText("K7Q2")).toBeInTheDocument()
  expect(screen.queryByText(/Asking T3 Code/)).not.toBeInTheDocument()
  unmount()
  mockWaiting = null
  show({ step: "done" })
  expect(screen.getByRole("status")).toHaveTextContent("Signed in to T3 Code.")
  // The dialog has an icon of its own with the same name.
  await userEvent.click(screen.getAllByRole("button", { name: "Close" })[0])
  expect(onClose).toHaveBeenCalledWith(true)
})
