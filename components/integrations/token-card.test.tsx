import { act, fireEvent, render, screen, within } from "@testing-library/react"
import type { AuthConnectionKey } from "@/lib/db/auth-connections"
import type { IntegrationAccountLane } from "@/lib/integrations/account-groups"
import { accountRow, appWith, personWith, tokenRow } from "@/lib/integrations/github-test-support"
import { TokenCard, TokenConsumers, type TokenCardProps } from "./token-card"

const actions = {
  check: jest.fn(),
  replace: jest.fn(),
  remove: jest.fn(async () => {}),
  stateOwner: jest.fn(async () => {}),
}
beforeEach(() => jest.clearAllMocks())

const bot = { kind: "bot" as const, id: "b1", name: "Reviewer", repositories: ["acme/app"] }
const lane = (
  key: AuthConnectionKey,
  patch: Partial<IntegrationAccountLane> = {}
): IntegrationAccountLane => ({ id: key.id, key, state: "ok", uses: [], ...patch })
const show = (of: IntegrationAccountLane, props: Partial<TokenCardProps> = {}) =>
  render(
    <TokenCard
      group={personWith(of.key ? [of.key] : [])}
      lane={of}
      open
      onOpenChange={jest.fn()}
      asking={false}
      actions={actions}
      arriving={false}
      {...props}
    />
  )
const own = tokenRow("k1", { kind: "self" }, { format: "fine-grained" })

it("says what the token covers and where it may write", () => {
  show(lane(tokenRow("k1", { kind: "owner", owner: "acme" }, { format: "fine-grained" })))
  expect(screen.getByRole("button", { expanded: true })).toHaveTextContent(
    "acmeOrganizationFine-grained token"
  )
  expect(screen.getByText("Repositories of acme only")).toBeInTheDocument()
})

it("says when an App of an earlier version has no key", () => {
  const account = accountRow("a1", { providerId: "github-app", health: "revoked" })
  const group = { id: "a1", account, rows: [account] }
  show({ id: "a1", state: "refused", uses: [] }, { group })
  expect(screen.getByRole("button", { expanded: true })).toHaveTextContent("No usable private key")
})

it("shows an App's key without a way to remove it alone", () => {
  const group = appWith({
    account: { status: { health: "healthy", checkedAt: "2026-12-01T00:00:00Z" } },
  })
  const key = group.connection!.keys[0]
  const { unmount } = show(lane(key), { group })
  expect(screen.getByRole("button", { expanded: true })).toHaveTextContent("GitHub App")
  expect(screen.getByText("App ID").nextSibling).toHaveTextContent("7")
  expect(screen.getByText("Repositories chosen in the installation")).toBeInTheDocument()
  expect(screen.getByText(/^The private key stays on this device/)).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Replace private key" }))
  expect(actions.replace).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole("button", { name: "Check again" }))
  expect(actions.check).toHaveBeenCalledTimes(1)
  unmount()
  show(lane(key), { group, actions: undefined })
  expect(screen.queryByRole("button", { name: "Replace private key" })).not.toBeInTheDocument()
})

it("keeps a closed card's buttons out of reach", () => {
  const { container } = show(lane(own), { open: false })
  expect(screen.getByRole("button", { expanded: false })).toBeInTheDocument()
  expect(container.querySelector("[inert]")).toContainElement(screen.getByText("Remove"))
})

it("asks before it removes the token, naming what stops, and lands on the harmless answer", async () => {
  show(lane(own, { uses: [bot] }))
  fireEvent.click(screen.getByRole("button", { name: "Remove" }))
  expect(screen.getByText(/^Reviewer will stop once you remove it/)).toBeInTheDocument()
  expect(screen.getByRole("button", { name: "Keep" })).toHaveFocus()
  expect(actions.remove).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Keep" }))
  expect(screen.getByRole("button", { name: "Remove" })).toHaveFocus()
  fireEvent.click(screen.getByRole("button", { name: "Remove" }))
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Remove token" })))
  expect(actions.remove).toHaveBeenCalledTimes(1)
})

it("sends one question at a time and none while GitHub asked to wait", () => {
  const { unmount } = show(lane(own))
  fireEvent.click(screen.getByRole("button", { name: "Check again" }))
  expect(actions.check).toHaveBeenCalledTimes(1)
  unmount()
  const asking = show(lane(own), { asking: true })
  expect(screen.getByText("Asking GitHub…")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Check again" }))
  expect(actions.check).toHaveBeenCalledTimes(1)
  asking.unmount()
  show(lane(own, { state: "waiting" }))
  expect(screen.getByRole("button", { name: "Check again" })).toBeDisabled()
})

it("asks whose token it is when nobody has said so", async () => {
  show(lane(tokenRow("k1", { kind: "unknown" })))
  expect(screen.getByText("Not stated; GitHub decides each time")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("radio", { name: "An organization" }))
  fireEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(screen.getByRole("alert")).toBeInTheDocument()
  expect(actions.stateOwner).not.toHaveBeenCalled()
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "acme" } })
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save" })))
  expect(actions.stateOwner).toHaveBeenCalledWith({ kind: "owner", owner: "acme" })
})

it("only shows a credential where it cannot be changed", () => {
  const account = accountRow("app", { providerId: "github-app" })
  show({ id: "app", state: "ok", uses: [] }, {
    group: { id: "app", account, rows: [account] },
    actions: undefined,
  } as Partial<TokenCardProps>)
  expect(screen.getAllByRole("button")).toHaveLength(1)
  expect(screen.getByText(/private key stays on this device/)).toBeInTheDocument()
})

describe("TokenConsumers", () => {
  it("leads from each consumer to where it is set up", () => {
    render(
      <TokenConsumers
        lane={{
          id: "k1",
          state: "ok",
          uses: [
            bot,
            { kind: "workflow", id: "w 1", name: "Daily", repositories: [] },
            { kind: "issues", id: "issues", repositories: ["acme/app"] },
          ],
        }}
      />
    )
    const links = within(screen.getByRole("list", { name: "Used by" })).getAllByRole("link")
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      expect.stringContaining("b1"),
      "/workflows/editor?id=w%201",
      "/issues",
    ])
    expect(links[0]).toHaveTextContent("Revieweracme/app")
  })

  it("says when nothing uses the token, and when what does stands still", () => {
    const { rerender } = render(<TokenConsumers lane={{ id: "k1", state: "ok", uses: [] }} />)
    expect(screen.getByText(/^Nothing uses it yet/)).toBeInTheDocument()
    rerender(<TokenConsumers lane={{ id: "k1", state: "refused", uses: [bot] }} />)
    expect(screen.getByRole("link")).toHaveTextContent("Stopped until you fix it")
  })
})
