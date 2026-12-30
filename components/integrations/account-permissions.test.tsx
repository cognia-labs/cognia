/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { toast } from "sonner"
import { listAuthConnections } from "@/lib/db/auth-connections"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  groupIntegrationAccounts,
  type IntegrationAccountGroup,
} from "@/lib/integrations/account-groups"
import {
  authorizeIntegrationConnection,
  readConnectionAccess,
} from "@/lib/integrations/connect-account"
import { readGithubAccess } from "@/lib/integrations/github-access"
import { connectGithubToken } from "@/lib/integrations/github-connection"
import {
  accountRow,
  connectScriptedApp,
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  scriptedGithub,
  scriptedGithubApp,
} from "@/lib/integrations/github-test-support"
import { listRegisteredIntegrationEntries } from "@/lib/integrations/registry"
import { AccountPermissions } from "./account-permissions"
import type { IntegrationEntry } from "./integration-labels"

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }))
jest.mock("@/lib/integrations/connect-account", () => ({
  authorizeIntegrationConnection: jest.fn(),
  readConnectionAccess: jest.fn(),
}))

const restoreDb = setupDbTestFixture({ seeded: false })
let host: ReturnType<typeof installGithubHost>
beforeEach(async () => {
  await restoreDb()
  jest.clearAllMocks()
  host = installGithubHost()
  installGithubPlugin()
})
afterEach(() => host.dispose())

const row = (name: string) => screen.getByText(name).closest("li")!
const press = (name: string) =>
  act(async () => fireEvent.click(screen.getByRole("button", { name })))

describe("a GitHub person", () => {
  let group: IntegrationAccountGroup
  beforeEach(async () => {
    const token = fineGrained("own")
    const github = scriptedGithub({ [token]: githubUser(42, "octo") })
    await connectGithubToken({ token }, { fetch: github.fetch })
    group = groupIntegrationAccounts(
      await getDb().integrationAccounts.toArray(),
      await listAuthConnections()
    )[0]
  })
  const show = (canChange = true) =>
    render(
      <AccountPermissions
        group={group}
        entries={listRegisteredIntegrationEntries()}
        canChange={canChange}
      />
    )
  const access = () => readGithubAccess(group.account)

  it("reads after connecting and writes only once a person allowed it", async () => {
    show()
    await waitFor(() => expect(row("Read")).toHaveTextContent("On"))
    expect(row("Write")).toHaveTextContent("Create issue. Each one still needs approval.Off")
    await press("Allow: Write")
    expect(await access()).toBe("read")
    await act(async () =>
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Allow" }))
    )
    await waitFor(() => expect(row("Write")).toHaveTextContent("Allowed"))
    expect(await access()).toBe("write")
    expect(row("Actions that cannot be undone")).toHaveTextContent("Off")
  })

  it("takes one step back at a time", async () => {
    show()
    await waitFor(() => expect(row("Read")).toHaveTextContent("On"))
    await press("Allow: Actions that cannot be undone")
    await act(async () =>
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Allow" }))
    )
    await waitFor(async () => expect(await access()).toBe("full"))
    fireEvent.click(await screen.findByRole("button", { name: /^Withdraw: Actions/ }))
    await waitFor(async () => expect(await access()).toBe("write"))
    fireEvent.click(await screen.findByRole("button", { name: "Withdraw: Write" }))
    await waitFor(async () => expect(await access()).toBe("read"))
    // Reading is what the connection is for; removing the account ends it.
    expect(screen.queryByRole("button", { name: "Withdraw: Read" })).not.toBeInTheDocument()
  })

  it("only shows the state where it cannot be changed", async () => {
    show(false)
    await waitFor(() => expect(row("Read")).toHaveTextContent("On"))
    expect(screen.queryByRole("button", { name: /Allow|Withdraw/ })).not.toBeInTheDocument()
  })

  it("says that a plugin has to run before it can be allowed anything", () => {
    render(<AccountPermissions group={group} entries={[]} canChange />)
    expect(screen.getByText(/is not running\. Start it/)).toBeInTheDocument()
  })
})

describe("a service the Host signs in to", () => {
  const account = accountRow("cal", { pluginId: "calendar", connectionId: "c1" })
  const entry = {
    pluginId: "calendar",
    definition: {
      id: "github",
      label: "Calendar",
      authStrategies: [{ id: "connection", type: "connection" }],
      limitations: ["nativePushNotifications", "No time zones"],
      actions: [
        { id: "list", label: "List events", risk: "read" },
        { id: "create", label: "Create event", risk: "write" },
      ],
    },
  } as unknown as IntegrationEntry
  const show = () =>
    render(
      <AccountPermissions
        group={{ id: "cal", account, rows: [account] }}
        entries={[entry]}
        canChange
      />
    )

  it("does not ask again for what is allowed, and asks for the rest on its own", async () => {
    jest.mocked(readConnectionAccess).mockResolvedValue({ read: true, write: false })
    show()
    await waitFor(() => expect(row("Read")).toHaveTextContent("On"))
    expect(screen.queryByRole("button", { name: "Allow: Read" })).not.toBeInTheDocument()
    await press("Allow: Write")
    expect(authorizeIntegrationConnection).toHaveBeenCalledWith({
      pluginId: "calendar",
      definition: entry.definition,
      access: "write",
      expectedRef: "c1",
    })
    expect(toast.success).toHaveBeenCalled()
  })

  it("says so when it did not work out, and names what the plugin leaves out", async () => {
    jest.mocked(readConnectionAccess).mockResolvedValue({ read: false, write: false })
    jest.mocked(authorizeIntegrationConnection).mockRejectedValue(new Error("denied"))
    show()
    fireEvent.click(await screen.findByRole("button", { name: "Allow: Read" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    expect(screen.getByText("No time zones")).toBeInTheDocument()
    expect(screen.getByText(/^Reminders and push notifications/)).toBeInTheDocument()
  })
})

it("lists all actions only when asked", () => {
  const actions = ["a", "b", "c", "d"].map((id) => ({ id, label: `Do ${id}`, risk: "read" }))
  const account = accountRow("x", { pluginId: "x", providerId: "tracker" })
  const entry = {
    pluginId: "x",
    definition: { id: "github", label: "X", authStrategies: [], actions },
  } as unknown as IntegrationEntry
  render(
    <AccountPermissions group={{ id: "x", account, rows: [account] }} entries={[entry]} canChange />
  )
  expect(row("Read")).toHaveTextContent("Do a, Do b, Do c and 1 more")
  expect(screen.queryByText("Do d")).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole("button", { name: "Show all actions", expanded: false }))
  expect(screen.getByText("Do d")).toBeInTheDocument()
})

it("lets a person decide what a GitHub App may do, the same way", async () => {
  await connectScriptedApp(scriptedGithubApp({ 42: { owner: "acme" } }))
  const [group] = groupIntegrationAccounts(
    await getDb().integrationAccounts.toArray(),
    await listAuthConnections()
  )
  render(
    <AccountPermissions group={group} entries={listRegisteredIntegrationEntries()} canChange />
  )
  await waitFor(() => expect(row("Read")).toHaveTextContent("On"))
  expect(row("Write")).toHaveTextContent("Off")
  await press("Allow: Write")
  await act(async () =>
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Allow" }))
  )
  await waitFor(async () => expect(await readGithubAccess(group.account)).toBe("write"))
})
