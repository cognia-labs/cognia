import { act, fireEvent, render, screen } from "@testing-library/react"
import { accountRow, appWith, personWith, tokenRow } from "@/lib/integrations/github-test-support"
import type { AccountBoardProps } from "./account-board"
import { AccountDetail, type AccountDetailProps } from "./account-detail"

let mockBoard: AccountBoardProps | undefined
jest.mock("./account-board", () => ({
  AccountBoard: (props: AccountBoardProps) => {
    mockBoard = props
    return <p>board</p>
  },
}))
jest.mock("./account-permissions", () => ({ AccountPermissions: () => <p>permissions</p> }))
jest.mock("./account-events", () => ({
  AccountEvents: ({ onSubscribe }: { onSubscribe: () => void }) => (
    <button onClick={onSubscribe}>subscribe</button>
  ),
}))
jest.mock("./account-removal-dialog", () => ({
  IntegrationAccountRemovalDialog: ({
    accounts,
    onPause,
  }: {
    accounts: { id: string }[]
    onPause?: () => void
  }) => (
    <div role="dialog">
      remove {accounts.map(({ id }) => id).join()}
      {onPause && <button onClick={onPause}>pause instead</button>}
    </div>
  ),
}))
jest.mock("./use-integration-accounts", () => ({
  useAccountLanes: ({ connection }: { connection?: { keys: { id: string }[] } }) =>
    (connection?.keys ?? []).map((key) => ({ id: key.id, key, state: "refused", uses: [] })),
}))
const mockActions = {
  asking: new Set<string>(),
  canCheck: true,
  check: jest.fn(),
  checkToken: jest.fn(),
  removeToken: jest.fn(async () => true),
  stateTokenOwner: jest.fn(async () => true),
  setEnabled: jest.fn(async () => {}),
}
jest.mock("./use-account-actions", () => ({ useAccountActions: () => mockActions }))

const key = tokenRow("k1", { kind: "self" })
const person = personWith([key])
const onConnect = jest.fn()
const onSubscribe = jest.fn()
const show = (props: Partial<AccountDetailProps> = {}) =>
  render(
    <AccountDetail
      shown={{ group: person, condition: { kind: "ok" } }}
      entries={[]}
      subscriptions={0}
      runsHere
      onConnect={onConnect}
      onSubscribe={onSubscribe}
      {...props}
    />
  )
beforeEach(() => {
  jest.clearAllMocks()
  mockBoard = undefined
})

it("offers for one token what concerns that token", async () => {
  show()
  const token = mockBoard!.actions!.token(mockBoard!.lanes[0])!
  token.replace()
  expect(onConnect).toHaveBeenLastCalledWith({ kind: "replace-token", group: person, token: key })
  token.check()
  expect(mockActions.checkToken).toHaveBeenCalledWith("k1")
  await token.remove()
  expect(mockActions.removeToken).toHaveBeenCalledWith("k1")
  await token.stateOwner({ kind: "self" })
  expect(mockActions.stateTokenOwner).toHaveBeenCalledWith("k1", { kind: "self" })
  mockBoard!.actions!.addToken!()
  expect(onConnect).toHaveBeenLastCalledWith({ kind: "add-token", group: person })
  fireEvent.click(screen.getByRole("button", { name: "subscribe" }))
  expect(onSubscribe).toHaveBeenCalled()
})

it("gives an App a new key, and never a second one", () => {
  const app = appWith()
  show({ shown: { group: app, condition: { kind: "ok" } } })
  mockBoard!.actions!.token(mockBoard!.lanes[0])!.replace()
  expect(onConnect).toHaveBeenLastCalledWith({
    kind: "replace-token",
    group: app,
    token: app.connection!.keys[0],
  })
  expect(mockBoard!.actions!.addToken).toBeUndefined()
})

it("removes the whole person after asking, or pauses instead", () => {
  show()
  act(() => mockBoard!.actions!.remove())
  expect(screen.getByRole("dialog")).toHaveTextContent("remove a1")
  fireEvent.click(screen.getByRole("button", { name: "pause instead" }))
  expect(mockActions.setEnabled).toHaveBeenCalledWith(false)
})

it("asks GitHub nothing for a paused account, and resumes it", () => {
  show({ shown: { group: person, condition: { kind: "paused" } } })
  expect(mockBoard!.actions).toMatchObject({ check: undefined, addToken: undefined })
  fireEvent.click(screen.getByRole("button", { name: "Resume account" }))
  expect(mockActions.setEnabled).toHaveBeenCalledWith(true)
  act(() => mockBoard!.actions!.remove())
  expect(screen.queryByRole("button", { name: "pause instead" })).not.toBeInTheDocument()
})

it("lets an account from before connections only be checked or signed in to", () => {
  const account = accountRow("old", { label: "typed", health: "revoked" })
  show({
    shown: {
      group: { id: "old", account, rows: [account] },
      condition: { kind: "refused", count: 1 },
    },
  })
  expect(screen.queryByText("permissions")).not.toBeInTheDocument()
  expect(mockBoard!.actions!.addToken).toBeUndefined()
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }))
  expect(onConnect).toHaveBeenCalledWith({ kind: "sign-in", account })
})

it("can only be looked at where integrations do not run, and leads back to the list", () => {
  const onBack = jest.fn()
  show({
    runsHere: false,
    onBack,
    shown: { group: person, condition: { kind: "refused", count: 1 } },
  })
  expect(mockBoard!.actions).toBeUndefined()
  expect(screen.queryByRole("button", { name: "Replace token" })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "All accounts" }))
  expect(onBack).toHaveBeenCalled()
})
