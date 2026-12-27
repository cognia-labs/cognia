import { act, fireEvent, render, screen, within } from "@testing-library/react"
import type {
  IntegrationActionJob,
  PluginIntegrationDef,
} from "@cognia/plugin-contract/types/plugin/plugin-integration"
import { IntegrationActionJobList } from "./action-job-list"

const mockApprove = jest.fn()
const mockCancel = jest.fn()
let mockHosts: Promise<Map<string, string>>

jest.mock("@/lib/integrations/action-runner", () => ({
  approveIntegrationActionJob: (...args: unknown[]) => mockApprove(...args),
  cancelIntegrationActionJob: (...args: unknown[]) => mockCancel(...args),
}))
jest.mock("@/hooks/outbound/use-known-repositories", () => ({
  resolveAccountHosts: () => mockHosts,
}))
jest.mock("@/lib/integrations/action-job-view", () => ({
  ...jest.requireActual("@/lib/integrations/action-job-view"),
  actionJobOriginName: async (origin: { id?: string }) =>
    origin.id === "s1" ? "Fix the login" : undefined,
}))

const entries = [
  {
    pluginId: "github-delivery",
    definition: {
      id: "github",
      actions: [
        {
          id: "commentIssue",
          label: "commentIssue",
          operationId: "github.commentIssue",
          risk: "write",
          scopeSelectors: [{ kind: "repository", jsonPointer: "/repoFullName" }],
        },
      ],
    } as unknown as PluginIntegrationDef,
  },
]
const accounts = [
  { id: "app", label: "Acme bot", providerId: "github-app", authSessionId: "a" },
  { id: "work", label: "octocat", providerId: "github-pat", authSessionId: "b" },
]
const job = (over: Partial<IntegrationActionJob>): IntegrationActionJob => ({
  id: "job-1",
  pluginId: "github-delivery",
  integrationId: "github",
  accountId: "app",
  actionId: "commentIssue",
  input: { repoFullName: "acme/app", issueNumber: 12, body: "Fixed in main." },
  status: "awaiting_approval",
  risk: "write",
  attempts: 0,
  maxAttempts: 5,
  source: "chat",
  createdAt: "2026-12-27T00:00:00.000Z",
  updatedAt: "2026-12-27T00:00:00.000Z",
  ...over,
})
const show = async (jobs: IntegrationActionJob[]) => {
  await act(async () => {
    render(<IntegrationActionJobList jobs={jobs} accounts={accounts} entries={entries} />)
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockHosts = Promise.resolve(
    new Map([
      ["app", "github.com"],
      ["work", "ghe.acme.io"],
    ])
  )
})

describe("IntegrationActionJobList", () => {
  const first = job({ outbound: { ownerRef: "tool-call:s1" } })
  const second = job({
    id: "job-2",
    accountId: "work",
    input: { repoFullName: "acme/site", issueNumber: 3, body: "Please close this." },
    source: "workflow",
  })

  it.each([
    ["in order", [first, second]],
    ["reversed", [second, first]],
  ])("tells two jobs of one kind apart and answers the one named (%s)", async (_order, jobs) => {
    await show(jobs)
    const row = screen.getByRole("article", {
      name: "Comment on issue, ghe.acme.io/acme/site#3",
    })
    expect(row).toHaveTextContent("As octocat")
    expect(row).toHaveTextContent("From a workflow")
    expect(row).toHaveTextContent("Please close this.")
    expect(row).not.toHaveTextContent("Fixed in main.")

    fireEvent.click(
      screen.getByRole("button", { name: "Approve: Comment on issue, ghe.acme.io/acme/site#3" })
    )
    expect(mockApprove.mock.calls).toEqual([["job-2", { actor: "person" }]])
    fireEvent.click(
      screen.getByRole("button", { name: "Cancel: Comment on issue, github.com/acme/app#12" })
    )
    expect(mockCancel.mock.calls).toEqual([["job-1", { actor: "person" }]])
  })

  it("names the chat that asked and offers the whole input", async () => {
    await show([first])
    const row = screen.getByRole("article")
    expect(row).toHaveTextContent("As Acme bot · From a chat: Fix the login")
    expect(within(row).getByText(/"repoFullName": "acme\/app"/)).toBeInTheDocument()
  })

  it("cannot be approved before it is known which server the repository is on", async () => {
    mockHosts = new Promise(() => {})
    await show([first])
    expect(screen.getByRole("button", { name: /^Approve/ })).toBeDisabled()
    expect(screen.getByRole("article")).toHaveTextContent("Target not named")
  })

  it("says when outbound authorization holds a job", async () => {
    await show([
      job({ outbound: { ownerRef: "bot:b1", held: { receiptId: "r1", heldAt: "now" } } }),
    ])
    expect(screen.getByText(/Held by outbound authorization/)).toBeInTheDocument()
  })

  it("asks a person to check an unknown outcome only when nothing will look it up", async () => {
    await show([
      job({ status: "cancelled", remoteOutcome: "unknown" }),
      job({ id: "job-2", status: "retry_wait", remoteOutcome: "unknown" }),
    ])
    const [settled, waiting] = screen.getAllByRole("alert")
    expect(settled).toHaveTextContent("Remote outcome unknown. Check the service")
    expect(waiting).toHaveTextContent("Cognia looks for the result there before it writes again.")
    expect(screen.queryByRole("button", { name: /^Approve/ })).not.toBeInTheDocument()
    expect(screen.getAllByRole("button", { name: /^Cancel/ })).toHaveLength(1)
  })

  it("says so when there are no jobs", async () => {
    await show([])
    expect(screen.getByText("No action jobs yet.")).toBeInTheDocument()
  })
})
