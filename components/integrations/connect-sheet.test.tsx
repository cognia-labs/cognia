import { act, fireEvent, render, screen } from "@testing-library/react"
import { accountRow, appWith, personWith, tokenRow } from "@/lib/integrations/github-test-support"
import { ConnectSheet, type ConnectRequest } from "./connect-sheet"
import type { GithubAppFormProps } from "./github-app-form"
import type { GithubTokenFormProps } from "./github-token-form"
import type { IntegrationEntry } from "./integration-labels"
import type { StrategyFormProps } from "./strategy-form"

let mockToken: GithubTokenFormProps | undefined
let mockStrategy: StrategyFormProps | undefined
let mockApp: GithubAppFormProps | undefined
jest.mock("./github-app-form", () => ({
  GithubAppForm: (props: GithubAppFormProps) => {
    mockApp = props
    return <p>app form</p>
  },
}))
jest.mock("./github-token-form", () => ({
  GithubTokenForm: (props: GithubTokenFormProps) => {
    mockToken = props
    return <p>token form</p>
  },
}))
jest.mock("./strategy-form", () => ({
  StrategyForm: (props: StrategyFormProps) => {
    mockStrategy = props
    return <p>{props.strategy.id} form</p>
  },
}))

const github = {
  pluginId: "github-delivery",
  definition: {
    id: "github",
    label: "GitHub",
    authStrategies: [
      { id: "app", type: "app", label: "App", providerId: "github-app" },
      { id: "pat", type: "personal-access-token", label: "PAT", providerId: "github-pat" },
    ],
  },
} as unknown as IntegrationEntry
const calendar = {
  pluginId: "calendar",
  definition: {
    id: "calendar",
    label: "Calendar",
    authStrategies: [{ id: "connection", type: "connection", label: "Sign in" }],
  },
} as unknown as IntegrationEntry

const onClose = jest.fn()
const onConnected = jest.fn()
const show = (request: ConnectRequest, entries = [github, calendar]) =>
  render(
    <ConnectSheet request={request} entries={entries} onClose={onClose} onConnected={onConnected} />
  )
const dialog = () => screen.getByRole("dialog")
const own = tokenRow("k1", { kind: "self" }, { format: "fine-grained" })
beforeEach(() => {
  jest.clearAllMocks()
  mockToken = mockStrategy = mockApp = undefined
})

it("lets the person choose a service, then starts GitHub with a personal token", async () => {
  show({ kind: "connect" })
  expect(dialog()).toHaveAccessibleName("Connect an account")
  fireEvent.click(screen.getByRole("button", { name: /^GitHub/ }))
  expect(dialog()).toHaveAccessibleName("Connect GitHub")
  expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
    "Personal token",
    "GitHub App",
  ])
  expect(mockToken?.purpose).toEqual({ kind: "connect" })
  fireEvent.mouseDown(screen.getByRole("tab", { name: "GitHub App" }), { button: 0 })
  expect(await screen.findByText("app form")).toBeInTheDocument()
  expect(mockApp?.purpose).toEqual({ kind: "connect", entry: github })
})

it("goes straight to the only service, and names what its button does", () => {
  show({ kind: "connect" }, [calendar])
  expect(dialog()).toHaveAccessibleName("Connect Calendar")
  const button = screen.getByRole("button", { name: "Authorize" })
  expect(button).toBeDisabled()
  act(() => mockStrategy!.onReadyChange(true))
  expect(button).toBeEnabled()
})

it.each([
  [{ kind: "add-token", group: personWith([own]) }, "Add a token for octo", "add"],
  [
    { kind: "replace-token", group: personWith([own]), token: own },
    "Replace the token for octo",
    "replace",
  ],
  [
    {
      kind: "replace-token",
      group: personWith([own]),
      token: tokenRow("k1", { kind: "all" }),
    },
    "Replace the token",
    "replace",
  ],
  [{ kind: "sign-in", account: accountRow("old") }, "Sign in to “old” again", "sign-in"],
] as const)("opens for one account: %#", (request, title, purpose) => {
  show(request as ConnectRequest)
  expect(dialog()).toHaveAccessibleName(title)
  expect(mockToken?.purpose.kind).toBe(purpose)
  expect(screen.queryByRole("tab")).not.toBeInTheDocument()
})

it.each([
  [
    { kind: "replace-token", group: appWith(), token: appWith().connection!.keys[0] },
    "Replace the private key of acme",
    "replace",
  ],
  [
    { kind: "sign-in", account: accountRow("old", { providerId: "github-app" }) },
    "Sign in to “old” again",
    "sign-in",
  ],
] as const)("asks for an App's key where the account is an App: %#", (request, title, purpose) => {
  show(request as ConnectRequest)
  expect(dialog()).toHaveAccessibleName(title)
  expect(mockApp?.purpose.kind).toBe(purpose)
  expect(mockToken).toBeUndefined()
  act(() => mockApp!.onBusyChange(true))
  expect(screen.getByRole("button", { name: "Asking GitHub…" })).toBeDisabled()
})

it("stays open while GitHub is asked", () => {
  show({ kind: "add-token", group: personWith([own]) })
  act(() => mockToken!.onBusyChange(true))
  expect(screen.getByRole("button", { name: "Asking GitHub…" })).toBeDisabled()
  expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled()
  fireEvent.keyDown(dialog(), { key: "Escape" })
  expect(onClose).not.toHaveBeenCalled()
})

it("says what was connected and what it may do, then shows the account", () => {
  show({ kind: "connect", entry: github })
  act(() =>
    mockToken!.onConnected({
      account: accountRow("new", { label: "octo" }),
      login: "octo",
      key: own,
      outcome: "connected",
    })
  )
  expect(screen.getByRole("status")).toHaveTextContent("octoConnected")
  expect(dialog()).toHaveTextContent("Fine-grained token")
  expect(dialog()).toHaveTextContent("Can write to repositories of octo")
  const finish = screen.getByRole("button", { name: "Done" })
  expect(finish).toHaveFocus()
  fireEvent.click(finish)
  expect(onConnected).toHaveBeenCalledWith("new")
  expect(onClose).toHaveBeenCalled()
})

it("says what a connected App reaches", () => {
  show({ kind: "sign-in", account: accountRow("old", { providerId: "github-app" }) })
  act(() =>
    mockApp!.onConnected({
      account: accountRow("old", { providerId: "github-app", label: "acme" }),
      login: "acme",
      key: tokenRow("k1", { kind: "all" }, { format: "app-key" }),
      outcome: "keyReplaced",
    })
  )
  expect(screen.getByRole("status")).toHaveTextContent("acmeThe new private key is in place")
  expect(dialog()).toHaveTextContent("Reaches the repositories chosen in the installation")
  expect(dialog()).not.toHaveTextContent("Reaches every repository you can")
})

it("shows the new account also when the sheet is just closed", () => {
  show({ kind: "connect", entry: calendar })
  act(() => mockStrategy!.onConnected(accountRow("cal")))
  fireEvent.keyDown(dialog(), { key: "Escape" })
  expect(onConnected).toHaveBeenCalledWith("cal")
})
