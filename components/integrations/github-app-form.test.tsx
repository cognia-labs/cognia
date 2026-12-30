/** @jest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { createIntegrationAccount } from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { listAuthConnections } from "@/lib/db/auth-connections"
import { groupIntegrationAccounts } from "@/lib/integrations/account-groups"
import {
  appKey,
  connectScriptedApp,
  installGithubHost,
  installGithubPlugin,
  scriptedGithubApp,
} from "@/lib/integrations/github-test-support"
import { listRegisteredIntegrationEntries } from "@/lib/integrations/registry"
import { selectOption } from "@/lib/testing/select-option"
import { GithubAppForm, type GithubAppPurpose } from "./github-app-form"

const mockFetch = jest.fn()
jest.mock("@/lib/network/proxy-fetch", () => ({
  ...jest.requireActual("@/lib/network/proxy-fetch"),
  proxyFetch: (...args: unknown[]) => mockFetch(...args),
}))

const onReadyChange = jest.fn()
const onConnected = jest.fn()
const onBusyChange = jest.fn()
const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
let github: ReturnType<typeof scriptedGithubApp>
beforeEach(async () => {
  await restoreDb()
  jest.clearAllMocks()
  host = installGithubHost()
  installGithubPlugin()
  github = scriptedGithubApp({ 42: { owner: "acme" }, 43: { owner: "beta" } })
  mockFetch.mockImplementation(github.fetch)
})
afterEach(() => host.dispose())

const show = (purpose: GithubAppPurpose) =>
  render(
    <GithubAppForm
      id="form"
      purpose={purpose}
      busy={false}
      onBusyChange={onBusyChange}
      onReadyChange={onReadyChange}
      onConnected={onConnected}
    />
  )
const connect = () => show({ kind: "connect", entry: listRegisteredIntegrationEntries()[0] })
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
const enter = (key = appKey()) => {
  type("App ID", "7")
  type("Private key", key)
}
const findButton = () => screen.getByRole("button", { name: "Discover installations" })
/** Signing with the key takes the browser's own time. */
async function settled(start: () => void) {
  onBusyChange.mockClear()
  start()
  await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false))
}
const find = () => settled(() => fireEvent.click(findButton()))
const submit = () => settled(() => fireEvent.submit(document.querySelector("form")!))
const ready = () => onReadyChange.mock.lastCall![0] as boolean

it("finds the installations with the key and connects the chosen one", async () => {
  connect()
  expect(screen.getByLabelText("App ID")).toHaveFocus()
  expect(findButton()).toBeDisabled()
  // The file GitHub hands out, as it is.
  enter(appKey("app", "pkcs1"))
  await find()
  await selectOption(screen.getByLabelText("Installation"), "43")
  expect(ready()).toBe(false)
  fireEvent.click(screen.getByRole("checkbox"))
  expect(ready()).toBe(true)
  await submit()
  expect(onConnected).toHaveBeenCalledWith({
    account: expect.objectContaining({ remoteAccountId: "43", dedicatedAppConfirmed: true }),
    login: "beta",
    key: expect.objectContaining({ format: "app-key", status: "valid" }),
    outcome: "connected",
  })
  expect(onBusyChange).toHaveBeenLastCalledWith(false)
})

it("chooses the only installation itself, but never says yes for the person", async () => {
  delete github.installations[43]
  connect()
  enter()
  await find()
  expect(screen.getByLabelText("Installation")).toHaveValue("42")
  expect(ready()).toBe(false)
})

it("forgets the installations when the key they were found with changes", async () => {
  connect()
  enter()
  await find()
  expect(screen.getByLabelText("Installation")).toBeInTheDocument()
  type("Private key", "OTHER")
  expect(screen.queryByLabelText("Installation")).not.toBeInTheDocument()
})

it("does not send a refused key again until something changed", async () => {
  github.asApp = () => ({ status: 401, body: { message: "Bad credentials" } })
  connect()
  enter()
  await find()
  expect(screen.getByRole("alert")).toHaveTextContent(/does not accept this key for this App/)
  expect(screen.getByLabelText("Private key")).toHaveAttribute("aria-invalid", "true")
  expect(findButton()).toBeDisabled()
  expect(github.appRequests).toHaveLength(1)
  type("App ID", "8")
  expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  expect(findButton()).toBeEnabled()
  expect(host.everySecret()).toBe("")
})

it.each([
  ["what is no key", { key: "KEY" }, undefined, /This is not an RSA private key/],
  ["an answer that did not come", {}, { offline: true }, /could not be reached/],
  [
    "a limit",
    {},
    { status: 429, headers: { "retry-after": "60" }, body: {} },
    /asked to wait until/i,
  ],
] as const)("says what is wrong: %s", async (_name, { key }: { key?: string }, answer, text) => {
  if (answer) github.asApp = () => answer
  connect()
  enter(key)
  await find()
  expect(screen.getByRole("alert")).toHaveTextContent(text)
})

it("says that the App has to be installed first", async () => {
  github.installations = {}
  github.asApp = () => ({ body: [] })
  connect()
  enter()
  await find()
  expect(screen.getByRole("alert")).toHaveTextContent(/not installed anywhere yet/)
})

it("asks the Enterprise server a person named, and no other", async () => {
  connect()
  fireEvent.click(screen.getByRole("button", { name: /Enterprise/ }))
  const server = screen.getByRole("textbox", { name: /Enterprise/ })
  fireEvent.change(server, { target: { value: "not a server" } })
  enter()
  expect(findButton()).toBeDisabled()
  fireEvent.change(server, { target: { value: "https://ghe.example.com" } })
  await find()
  expect(github.appRequests.map(({ url }) => new URL(url).origin)).toEqual([
    "https://ghe.example.com",
  ])
})

it("replaces the key of an App that is here, and asks for nothing else", async () => {
  await connectScriptedApp(github)
  const [group] = groupIntegrationAccounts(
    await getDb().integrationAccounts.toArray(),
    await listAuthConnections()
  )
  show({ kind: "replace", group })
  expect(screen.queryByLabelText("App ID")).not.toBeInTheDocument()
  type("New private key", appKey("newer"))
  expect(ready()).toBe(true)
  await submit()
  expect(onConnected).toHaveBeenCalledWith(
    expect.objectContaining({ login: "acme", outcome: "keyReplaced" })
  )
  expect(host.everySecret()).toContain(appKey("newer").trim().split("\n")[1])
})

it("signs in again to an App of an earlier version", async () => {
  const account = await createIntegrationAccount("github-delivery", {
    integrationId: "github",
    providerId: "github-app",
    authSessionId: "lost",
    remoteAccountId: "42",
    label: "Typed",
  })
  show({ kind: "sign-in", account })
  enter()
  expect(screen.queryByRole("button", { name: "Discover installations" })).not.toBeInTheDocument()
  expect(ready()).toBe(true)
  await submit()
  expect(onConnected).toHaveBeenCalledWith(
    expect.objectContaining({
      account: expect.objectContaining({ id: account.id }),
      login: "acme",
      outcome: "restored",
    })
  )
})
