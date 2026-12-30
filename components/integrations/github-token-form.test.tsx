/** @jest-environment jsdom */

import { useState } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { listAuthConnections } from "@/lib/db/auth-connections"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { groupIntegrationAccounts } from "@/lib/integrations/account-groups"
import { connectGithubToken } from "@/lib/integrations/github-connection"
import {
  accountRow,
  classic,
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
} from "@/lib/integrations/github-test-support"
import { GithubTokenForm, type GithubTokenPurpose } from "./github-token-form"

const mockFetch = jest.fn()
jest.mock("@/lib/network/proxy-fetch", () => ({
  ...jest.requireActual("@/lib/network/proxy-fetch"),
  proxyFetch: (...args: unknown[]) => mockFetch(...args),
}))

const own = fineGrained("own")
const team = fineGrained("team")
const other = classic("other")
let github: ReturnType<typeof scriptedGithub>
let host: ReturnType<typeof installGithubHost>
const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  jest.clearAllMocks()
  host = installGithubHost()
  installGithubPlugin()
  github = scriptedGithub({
    [own]: githubUser(42, "octo"),
    [team]: githubUser(42, "octo"),
    [other]: githubUser(7, "hubot"),
  })
  mockFetch.mockImplementation(github.fetch)
})
afterEach(() => host.dispose())

const onConnected = jest.fn()
const onReadyChange = jest.fn()
function Form({ purpose }: { purpose: GithubTokenPurpose }) {
  const [busy, setBusy] = useState(false)
  return (
    <GithubTokenForm
      id="form"
      purpose={purpose}
      busy={busy}
      onBusyChange={setBusy}
      onReadyChange={onReadyChange}
      onConnected={onConnected}
    />
  )
}
const show = (purpose: GithubTokenPurpose = { kind: "connect" }) =>
  render(<Form purpose={purpose} />)
const field = () => document.querySelector<HTMLInputElement>("input[type=password]")!
const enter = (token: string) => fireEvent.change(field(), { target: { value: token } })
const send = () => act(async () => void fireEvent.submit(document.querySelector("form")!))
const person = async () =>
  groupIntegrationAccounts(
    await getDb().integrationAccounts.toArray(),
    await listAuthConnections()
  )[0]
const nothingStored = async () => {
  expect(await getDb().integrationAccounts.count()).toBe(0)
  expect(await getDb().authConnections.count()).toBe(0)
  expect(host.everySecret()).toBe("")
}

it("connects the person GitHub names, with what they said about the token", async () => {
  show()
  expect(field()).toHaveFocus()
  expect(onReadyChange).toHaveBeenLastCalledWith(false)
  expect(screen.queryByRole("radio")).not.toBeInTheDocument()
  enter(` ${team}\n`)
  expect(onReadyChange).toHaveBeenLastCalledWith(true)
  fireEvent.click(screen.getByRole("radio", { name: "An organization" }))
  await send()
  expect(screen.getByRole("alert")).toHaveTextContent(/organization name/)
  expect(github.requests).toEqual([])

  fireEvent.change(screen.getByRole("textbox", { name: "Organization name" }), {
    target: { value: "acme" },
  })
  await send()
  await waitFor(() => expect(onConnected).toHaveBeenCalled())
  expect(onConnected.mock.calls[0][0]).toMatchObject({
    login: "octo",
    outcome: "connected",
    account: { label: "octo" },
    key: { reach: { kind: "owner", owner: "acme" }, format: "fine-grained" },
  })
  expect(github.requests).toHaveLength(1)
})

it.each([
  ["refused", { status: 401 }, /does not accept this token/, ""],
  ["blocked", { status: 403, body: { message: "suspended" } }, /GitHub refused the request/, ""],
  ["offline", { offline: true }, /could not be reached/, own],
  ["paused", { status: 429, headers: { "retry-after": "60" } }, /asked to wait/, own],
  ["unexpected", { status: 500 }, /did not say who/, ""],
] as const)(
  "stores nothing when the answer is %s, and keeps the token only where it was not judged",
  async (_name, answer, text, left) => {
    github.users[own] = answer
    show()
    enter(own)
    await send()
    expect(await screen.findByRole("alert")).toHaveTextContent(text)
    expect(field()).toHaveValue(left)
    expect(field()).toHaveFocus()
    expect(onConnected).not.toHaveBeenCalled()
    await nothingStored()
  }
)

it("does not send something that is no token", async () => {
  show()
  enter("hunter2")
  await send()
  expect(await screen.findByRole("alert")).toHaveTextContent(/not a personal access token/)
  expect(github.requests).toEqual([])
})

it("asks nothing about a classic token but says how far it reaches", () => {
  show()
  enter(other)
  expect(screen.getByText(/It reaches every repository you can/)).toBeInTheDocument()
  expect(screen.queryByRole("radio")).not.toBeInTheDocument()
})

it("asks an Enterprise Server by its own address, never by a bad one", async () => {
  show()
  enter(own)
  fireEvent.click(screen.getByRole("button", { name: "Use GitHub Enterprise Server" }))
  const server = screen.getByRole("textbox", { name: "Enterprise server address" })
  fireEvent.change(server, { target: { value: "http://ghe" } })
  await send()
  expect(server).toBeInvalid()
  expect(github.requests).toEqual([])
  fireEvent.change(server, { target: { value: "https://ghe.acme.io" } })
  await send()
  await waitFor(() => expect(onConnected).toHaveBeenCalled())
  expect(github.requests[0].url).toBe("https://ghe.acme.io/api/v3/user")
})

describe("with a person connected", () => {
  beforeEach(async () => {
    await connectGithubToken({ token: own })
    github.requests.length = 0
  })

  it("expects an organization's token beside the person's own", async () => {
    show({ kind: "add", group: await person() })
    enter(team)
    expect(screen.getByRole("radio", { name: "An organization" })).toBeChecked()
    expect(field()).toHaveFocus()
  })

  it("replaces a token without asking again what it covers", async () => {
    const group = await person()
    show({ kind: "replace", group, token: group.connection!.keys[0] })
    enter(team)
    expect(screen.queryByRole("radio")).not.toBeInTheDocument()
    await send()
    await waitFor(() => expect(onConnected).toHaveBeenCalled())
    expect(onConnected.mock.calls[0][0]).toMatchObject({ outcome: "tokenReplaced" })
    expect((await person()).connection!.keys).toHaveLength(1)
    expect(host.everySecret()).not.toContain(own)
  })

  it("does not take someone else's token for this person", async () => {
    show({ kind: "add", group: await person() })
    enter(other)
    await send()
    expect(await screen.findByRole("alert")).toHaveTextContent("belongs to hubot, not octo")
    expect((await person()).connection!.keys).toHaveLength(1)
    expect(host.everySecret()).not.toContain(other)
  })

  it("adds to the person when they connect a second time", async () => {
    show()
    enter(team)
    fireEvent.click(screen.getByRole("radio", { name: "An organization" }))
    fireEvent.change(screen.getByRole("textbox", { name: "Organization name" }), {
      target: { value: "acme" },
    })
    await send()
    await waitFor(() => expect(onConnected).toHaveBeenCalled())
    expect(onConnected.mock.calls[0][0]).toMatchObject({ outcome: "tokenAdded" })
    expect(await getDb().integrationAccounts.count()).toBe(1)
    expect((await person()).connection!.keys).toHaveLength(2)
  })
})

it("lets the person decide when an old account turns out to be someone else", async () => {
  const old = accountRow("old", { label: "typed", health: "revoked", remoteAccountId: "typed" })
  await getDb().integrationAccounts.add(old)
  show({ kind: "sign-in", account: old })
  enter(other)
  await send()
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This token belongs to hubot, and the account was called “typed”."
  )
  expect(onConnected).not.toHaveBeenCalled()
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Yes, as hubot" })))
  await waitFor(() => expect(onConnected).toHaveBeenCalled())
  expect(onConnected.mock.calls[0][0]).toMatchObject({
    outcome: "restored",
    login: "hubot",
    account: { id: "old" },
  })
})
