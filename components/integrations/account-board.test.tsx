import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { accountRow, appWith, personWith, tokenRow } from "@/lib/integrations/github-test-support"
import { AccountBoard, type AccountBoardProps } from "./account-board"

const actions = {
  check: jest.fn(),
  addToken: jest.fn(),
  token: jest.fn(() => undefined),
  togglePaused: jest.fn(),
  remove: jest.fn(),
}
beforeEach(() => jest.clearAllMocks())

const keys = [tokenRow("k1", { kind: "self" }), tokenRow("k2", { kind: "owner", owner: "acme" })]
const lanes = keys.map((key) => ({ id: key.id, key, state: "ok" as const, uses: [] }))
const show = (props: Partial<AccountBoardProps> = {}) =>
  render(
    <AccountBoard
      group={personWith(keys)}
      condition={{ kind: "ok" }}
      lanes={lanes}
      asking={new Set()}
      actions={actions}
      {...props}
    />
  )

it("says who the account is and shows one card at a time in full", () => {
  show()
  expect(
    screen.getByRole("region", { name: "Credentials of octo and what uses them" })
  ).toHaveTextContent(/octogithub\.comUser ID 42Ready/)
  const [first, second] = screen.getAllByRole("button", { expanded: false }).slice(-2)
  fireEvent.click(first)
  expect(first).toHaveAttribute("aria-expanded", "true")
  fireEvent.click(second)
  expect(first).toHaveAttribute("aria-expanded", "false")
  expect(second).toHaveAttribute("aria-expanded", "true")
})

it("names an App by its installation", () => {
  const group = appWith()
  const [key] = group.connection!.keys
  show({ group, lanes: [{ id: key.id, key, state: "ok", uses: [] }] })
  expect(
    screen.getByRole("region", { name: "Credentials of acme and what uses them" })
  ).toHaveTextContent(/acmegithub\.comInstallation ID 42Ready/)
})

it("checks once, keeps the focus meanwhile, and waits when GitHub asked to", () => {
  const { rerender } = show()
  const check = screen.getByRole("button", { name: "Check octo" })
  check.focus()
  fireEvent.click(check)
  const props = { group: personWith(keys), lanes, actions }
  rerender(<AccountBoard {...props} condition={{ kind: "ok" }} asking={new Set(["k1"])} />)
  fireEvent.click(check)
  expect(actions.check).toHaveBeenCalledTimes(1)
  expect(check).toHaveFocus()
  rerender(
    <AccountBoard
      {...props}
      condition={{ kind: "waiting", until: Date.now() + 90_000 }}
      asking={new Set()}
    />
  )
  expect(check).toBeDisabled()
  expect(screen.getByText(/^1:(30|29) left$/)).toBeInTheDocument()
})

it("offers a further token, pausing and removing", async () => {
  show()
  fireEvent.click(screen.getByRole("button", { name: "Add a token for another organization" }))
  expect(actions.addToken).toHaveBeenCalled()
  const user = userEvent.setup()
  await user.click(screen.getByRole("button", { name: "More actions for octo" }))
  await user.click(screen.getByRole("menuitem", { name: "Pause account" }))
  expect(actions.togglePaused).toHaveBeenCalled()
  await user.click(screen.getByRole("button", { name: "More actions for octo" }))
  await user.click(screen.getByRole("menuitem", { name: "Remove account" }))
  expect(actions.remove).toHaveBeenCalled()
})

it("keeps the focus on the board when the card that had it goes", () => {
  const { rerender } = show()
  screen.getAllByRole("button", { expanded: false }).at(-1)!.focus()
  rerender(
    <AccountBoard
      group={personWith(keys)}
      condition={{ kind: "ok" }}
      lanes={lanes.slice(0, 1)}
      asking={new Set()}
      actions={actions}
    />
  )
  expect(screen.getByRole("button", { name: /^Add a token/ })).toHaveFocus()
})

it("asks for a first token when the last one is gone", () => {
  show({ group: personWith([]), lanes: [], condition: { kind: "no-token" } })
  expect(screen.getByRole("button", { name: "Add a token" })).toBeInTheDocument()
})

it("has nothing to press while the account goes away or where it can only be looked at", () => {
  const { unmount } = show({ condition: { kind: "removing" } })
  expect(
    screen.queryByRole("button", { name: /^(Check|More actions for) octo/ })
  ).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: /Add a token/ })).not.toBeInTheDocument()
  unmount()
  const app = accountRow("app", { providerId: "github-app", label: "acme", remoteAccountId: "77" })
  show({
    group: { id: "app", account: app, rows: [app] },
    lanes: [{ id: "app", state: "ok", uses: [] }],
    actions: undefined,
  })
  expect(screen.getByText("Installation ID 77")).toBeInTheDocument()
  expect(screen.getAllByRole("button")).toHaveLength(1)
})
