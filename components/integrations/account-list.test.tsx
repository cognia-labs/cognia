import { fireEvent, render, screen, within } from "@testing-library/react"
import { accountRow, appWith, personWith, tokenRow } from "@/lib/integrations/github-test-support"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { AccountList, type AccountListProps } from "./account-list"
import type { IntegrationEntry } from "./integration-labels"
import type { ShownAccount } from "./use-integration-accounts"

const entries = [
  { pluginId: "github-delivery", definition: { id: "github", label: "GitHub" } },
  { pluginId: "calendar", definition: { id: "calendar", label: "Calendar" } },
] as unknown as IntegrationEntry[]
const alone = (
  id: string,
  condition: ShownAccount["condition"],
  patch?: Partial<IntegrationAccountRow>
): ShownAccount => {
  const account = accountRow(id, patch)
  return { group: { id, account, rows: [account] }, condition }
}
const onSelect = jest.fn()
const onShowStranded = jest.fn()
const show = (props: Partial<AccountListProps>) =>
  render(
    <AccountList
      accounts={[]}
      entries={entries}
      selectedId={undefined}
      onSelect={onSelect}
      stranded={0}
      onShowStranded={onShowStranded}
      {...props}
    />
  )

it("puts each account under its service, with the first thing to know about it", () => {
  const two = [tokenRow("k1", { kind: "self" }), tokenRow("k2", { kind: "owner", owner: "acme" })]
  show({
    selectedId: "app",
    accounts: [
      { group: personWith(two), condition: { kind: "ok" } },
      { group: appWith({ account: { id: "app" } }), condition: { kind: "ok" } },
      alone("old", { kind: "checking" }, { label: "typed" }),
      alone(
        "cal",
        { kind: "paused" },
        { pluginId: "calendar", integrationId: "calendar", providerId: "cal", label: "Work" }
      ),
    ],
  })
  const github = within(screen.getByRole("group", { name: "GitHub" }))
  expect(github.getAllByRole("button").map((row) => row.textContent)).toEqual([
    "octo2 tokensReady",
    "acmeGitHub AppReady",
    "typedFrom an earlier versionBeing checked",
  ])
  expect(github.getByRole("button", { name: /acme/ })).toHaveAttribute("aria-current", "true")
  expect(github.getByRole("button", { name: /octo/ })).not.toHaveAttribute("aria-current")
  fireEvent.click(within(screen.getByRole("group", { name: "Calendar" })).getByRole("button"))
  expect(onSelect).toHaveBeenCalledWith("cal")
})

it("says it when a token was refused instead of counting tokens", () => {
  const refused = (id: string) => tokenRow(id, { kind: "self" }, { status: "rejected" })
  const group = personWith([refused("k1"), refused("k2")])
  show({ accounts: [{ group, condition: { kind: "refused", count: 2 } }] })
  expect(screen.getByRole("button", { name: "octo 2 tokens refused" })).toBeInTheDocument()
})

it("mentions credentials without an account only when there are some", () => {
  show({})
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
  show({ stranded: 2 })
  fireEvent.click(screen.getByRole("button", { name: "2 GitHub credentials have no account" }))
  expect(onShowStranded).toHaveBeenCalled()
})
