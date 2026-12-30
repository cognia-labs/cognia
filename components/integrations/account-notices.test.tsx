import { fireEvent, render, screen } from "@testing-library/react"
import type { IntegrationAccountGroup } from "@/lib/integrations/account-groups"
import { accountRow, appWith, personWith, tokenRow } from "@/lib/integrations/github-test-support"
import { AccountNotices, type AccountNoticesProps } from "./account-notices"

const actions = {
  onReplaceToken: jest.fn(),
  onAddToken: jest.fn(),
  onSignIn: jest.fn(),
  onCheck: jest.fn(),
  onResume: jest.fn(),
}
beforeEach(() => jest.clearAllMocks())

const person = personWith([
  tokenRow("mine", { kind: "self" }),
  tokenRow("team", { kind: "owner", owner: "acme" }, { status: "rejected" }),
])
const other = (patch: Parameters<typeof accountRow>[1]): IntegrationAccountGroup => {
  const account = accountRow("a1", { label: "acme", providerId: "github-app", ...patch })
  return { id: "a1", account, rows: [account] }
}
const show = (props: Partial<AccountNoticesProps> & Pick<AccountNoticesProps, "condition">) =>
  render(<AccountNotices group={person} lanes={[]} asking={false} {...actions} {...props} />)

it("names the refused token, what stopped with it, and replaces that one", () => {
  show({
    condition: { kind: "refused", count: 1 },
    lanes: [
      { id: "mine", key: person.connection!.keys[0], state: "ok", uses: [] },
      {
        id: "team",
        key: person.connection!.keys[1],
        state: "refused",
        uses: [
          { kind: "bot", id: "b1", name: "Reviewer", repositories: [] },
          { kind: "inbox", id: "inbox", repositories: [] },
        ],
      },
    ],
  })
  const alert = screen.getByRole("alert")
  expect(alert).toHaveTextContent("The token for acme was refused")
  expect(alert).toHaveTextContent("Reviewer, Inbox stopped.")
  fireEvent.click(screen.getByRole("button", { name: "Replace token" }))
  expect(actions.onReplaceToken).toHaveBeenCalledWith("team")
})

it("names an App's refused key and what stopped with it", () => {
  const group = appWith({ key: { status: "rejected" } })
  const condition = { kind: "refused", count: 1 } as const
  const lane = { id: "k1", key: group.connection!.keys[0], state: "refused" as const }
  const { unmount } = show({
    group,
    condition,
    lanes: [{ ...lane, uses: [{ kind: "bot", id: "b1", name: "Reviewer", repositories: [] }] }],
  })
  expect(screen.getByRole("alert")).toHaveTextContent("The App’s private key was refused")
  expect(screen.getByRole("alert")).toHaveTextContent("Reviewer stopped.")
  fireEvent.click(screen.getByRole("button", { name: "Replace private key" }))
  expect(actions.onReplaceToken).toHaveBeenCalledWith("k1")
  unmount()
  show({ group, condition, lanes: [{ ...lane, uses: [] }] })
  expect(screen.getByRole("alert")).toHaveTextContent("Replace it to go on using the App.")
})

it("says for an App of an earlier version what it waits for", () => {
  const { unmount } = show({ group: other({}), condition: { kind: "checking" } })
  expect(screen.getByText("This account is being moved")).toBeInTheDocument()
  unmount()
  show({ group: other({ health: "revoked" }), condition: { kind: "refused", count: 1 } })
  expect(screen.getByText(/^Its private key is missing on this device/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }))
  expect(actions.onSignIn).toHaveBeenCalled()
})

it("does not call a permission missing that a higher one covers", () => {
  const status = {
    health: "degraded" as const,
    checkedAt: "",
    code: "permissions_missing",
    requiredPermissions: ["contents:read", "issues:write"],
    grantedPermissions: ["contents:write", "issues:read"],
  }
  show({
    group: appWith({ account: { health: "degraded", status } }),
    condition: { kind: "attention" },
  })
  expect(screen.getByText(/issues:write/)).toBeInTheDocument()
  expect(screen.queryByText(/contents:read/)).not.toBeInTheDocument()
})

it.each([
  ["no-token", "This account has no tokens left", "Add a token", "onAddToken"],
  ["paused", "This account is paused", "Resume account", "onResume"],
  ["unclear", "It is not known who this account belongs to", "Check again", "onCheck"],
] as const)("%s says so and offers the way out", (kind, title, button, action) => {
  show({ condition: { kind } })
  expect(screen.getByText(title)).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: button }))
  expect(actions[action]).toHaveBeenCalledTimes(1)
})

it("asks for a new sign-in where the refused token has no confirmed owner", () => {
  show({
    group: other({ providerId: "github-pat", health: "revoked", label: "typed" }),
    condition: { kind: "refused", count: 1 },
  })
  expect(screen.getByText("Sign in to “typed” again")).toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }))
  expect(actions.onSignIn).toHaveBeenCalled()
})

it.each([
  [{ installation: "suspended" }, /installation is suspended|suspended/i],
  [{ status: { code: "consumer-grant-required" }, pluginId: "calendar" }, /./],
  [{ status: { code: "odd", message: "Quota used up" } }, /Quota used up/],
] as const)("gives the service's reason: %j", (patch, text) => {
  show({ group: other(patch as never), condition: { kind: "attention" } })
  expect(screen.getByRole("status")).toHaveTextContent(text)
  expect(screen.getByRole("status")).not.toHaveTextContent("says only part of this account works")
})

it("lists the permissions a GitHub App is missing", () => {
  show({
    group: other({
      status: {
        requiredPermissions: ["checks:read", "issues:write"],
        grantedPermissions: ["issues:write"],
      },
    } as never),
    condition: { kind: "attention" },
  })
  expect(screen.getByText("Missing permissions: checks:read")).toBeInTheDocument()
})

it("offers nothing where accounts can only be looked at, and nothing at all when all is well", () => {
  const { rerender, container } = render(
    <AccountNotices group={person} lanes={[]} asking={false} condition={{ kind: "paused" }} />
  )
  expect(screen.getByRole("status")).toBeInTheDocument()
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
  rerender(<AccountNotices group={person} lanes={[]} asking={false} condition={{ kind: "ok" }} />)
  expect(container).toBeEmptyDOMElement()
})
