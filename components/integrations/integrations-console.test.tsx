import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import { listStrandedGithubCredentials } from "@/lib/integrations/github-stranded-credentials"
import { accountRow, personWith, tokenRow } from "@/lib/integrations/github-test-support"
import type { AccountDetailProps } from "./account-detail"
import type { ConnectSheetProps } from "./connect-sheet"
import { IntegrationsConsole, type IntegrationsPlace } from "./integrations-console"
import type { SubscriptionsPanelProps } from "./subscriptions-panel"
import type { ShownAccount } from "./use-integration-accounts"

let mockPlatform = "tauri"
let mockWidth = "desktop"
let mockEntries: unknown[] = []
let mockShown: ShownAccount[] | undefined
let mockData: Record<string, unknown> = {}
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: () => mockPlatform,
}))
jest.mock("@/hooks/ui", () => ({
  ...jest.requireActual("@/hooks/ui"),
  useBreakpoint: () => mockWidth,
}))
jest.mock("@/lib/integrations/github-stranded-credentials", () => ({
  ...jest.requireActual("@/lib/integrations/github-stranded-credentials"),
  listStrandedGithubCredentials: jest.fn(),
}))
jest.mock("@/lib/integrations/registry", () => ({
  getIntegrationRegistryRevision: () => 1,
  subscribeIntegrationRegistry: () => () => undefined,
  listRegisteredIntegrationEntries: () => mockEntries,
}))
jest.mock("@/components/feature-shell/feature-page-shell", () => ({
  FeaturePageShell: ({
    header,
    leftPane,
    children,
  }: {
    header: React.ReactNode
    leftPane?: { content: React.ReactNode }
    children: React.ReactNode
  }) => (
    <>
      {header}
      {leftPane && <aside>{leftPane.content}</aside>}
      <main>{children}</main>
    </>
  ),
}))
jest.mock("./use-integrations-data", () => ({ useIntegrationsData: () => mockData }))
jest.mock("./use-integration-accounts", () => ({
  useIntegrationAccounts: (rows: unknown) => rows && mockShown,
}))
let mockDetail: AccountDetailProps | undefined
jest.mock("./account-detail", () => ({
  AccountDetail: (props: AccountDetailProps) => {
    mockDetail = props
    return <p>detail of {props.shown.group.account.label}</p>
  },
}))
let mockSheet: ConnectSheetProps | undefined
jest.mock("./connect-sheet", () => ({
  ...jest.requireActual("./connect-sheet"),
  ConnectSheet: (props: ConnectSheetProps) => {
    mockSheet = props
    return <div role="dialog">connect</div>
  },
}))
let mockPanel: SubscriptionsPanelProps | undefined
jest.mock("./subscriptions-panel", () => ({
  SubscriptionsPanel: (props: SubscriptionsPanelProps) => {
    mockPanel = props
    return <p>subscriptions panel</p>
  },
}))
jest.mock("./action-job-list", () => ({
  IntegrationActionJobList: ({ jobs }: { jobs: { id: string }[] }) => (
    <p>{jobs.map(({ id }) => id).join()}</p>
  ),
}))

const octo: ShownAccount = {
  group: personWith([tokenRow("k1", { kind: "self" })]),
  condition: { kind: "ok" },
}
const acmeRow = accountRow("a2", { label: "acme", providerId: "github-app" })
const acme: ShownAccount = {
  group: { id: "a2", account: acmeRow, rows: [acmeRow, accountRow("a3")] },
  condition: { kind: "ok" },
}
const github = {
  pluginId: "github-delivery",
  definition: { id: "github", label: "GitHub", authStrategies: [], eventTypes: [], actions: [] },
}
const jobs = (rows: { id: string; status: string }[] = [], total = rows.length) => ({
  rows,
  total,
  showMore: undefined as (() => void) | undefined,
})
const nothing = {
  accounts: [] as IntegrationAccountRow[],
  subscriptions: [],
  waitingJobs: jobs(),
  jobsUnderway: jobs(),
  finishedJobs: jobs(),
  audit: [],
  nothingRecorded: true,
}
const some = { ...nothing, accounts: [octo.group.account, acmeRow], nothingRecorded: false }

const onNavigate = jest.fn()
const show = async (place: Partial<IntegrationsPlace> = {}) => {
  const view = render(<IntegrationsConsole tab="accounts" {...place} onNavigate={onNavigate} />)
  await act(async () => {})
  return view
}

beforeEach(() => {
  jest.clearAllMocks()
  mockPlatform = "tauri"
  mockWidth = "desktop"
  mockEntries = [github]
  mockShown = [octo, acme]
  mockData = some
  mockDetail = mockSheet = mockPanel = undefined
  jest
    .mocked(listStrandedGithubCredentials)
    .mockResolvedValue({ credentials: [], unopenedProfiles: [] })
})

describe("accounts", () => {
  it("shows the first account beside the list, or the one the link names", async () => {
    const { unmount } = await show()
    expect(screen.getByText("detail of octo")).toBeInTheDocument()
    fireEvent.click(within(screen.getByRole("complementary")).getByRole("button", { name: /acme/ }))
    expect(onNavigate).toHaveBeenCalledWith({ tab: "accounts", integrationAccountId: "a2" })
    unmount()
    // Any stored account of the person finds the person.
    await show({ integrationAccountId: "a3" })
    expect(screen.getByText("detail of acme")).toBeInTheDocument()
  })

  it("is a list first on a phone, and an account with a way back", async () => {
    mockWidth = "mobile"
    const { unmount } = await show()
    expect(screen.queryByText(/^detail of/)).not.toBeInTheDocument()
    expect(screen.getByRole("navigation", { name: "Accounts" })).toBeInTheDocument()
    unmount()
    await show({ integrationAccountId: "a2" })
    expect(screen.queryByRole("navigation", { name: "Accounts" })).not.toBeInTheDocument()
    mockDetail!.onBack!()
    expect(onNavigate).toHaveBeenCalledWith({ tab: "accounts" })
  })

  it("keeps list and account side by side on a tablet", async () => {
    mockWidth = "tablet"
    await show()
    expect(screen.queryByRole("complementary")).not.toBeInTheDocument()
    expect(screen.getByRole("navigation", { name: "Accounts" })).toBeInTheDocument()
    expect(screen.getByText("detail of octo")).toBeInTheDocument()
    expect(mockDetail!.onBack).toBeUndefined()
  })

  it("does not call the page empty before the accounts are read", async () => {
    mockData = { ...nothing, accounts: undefined, nothingRecorded: false }
    await show()
    expect(screen.queryByText("No service is connected yet")).not.toBeInTheDocument()
  })

  it("starts with the services when nothing is connected, and shows what was", async () => {
    mockShown = []
    mockData = nothing
    await show()
    expect(screen.queryByTestId("integrations-connect")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /^GitHub/ }))
    expect(mockSheet!.request).toEqual({ kind: "connect", entry: github })
    act(() => mockSheet!.onConnected("new"))
    expect(onNavigate).toHaveBeenCalledWith({ tab: "accounts", integrationAccountId: "new" })
    act(() => mockSheet!.onClose())
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })
})

it("shows credentials without an account, and looks again once some were cleared", async () => {
  jest.mocked(listStrandedGithubCredentials).mockResolvedValue({
    credentials: [{ id: "pat:1", kind: "token" }],
    unopenedProfiles: ["Home"],
  })
  await show()
  fireEvent.click(await screen.findByRole("button", { name: /no account/ }))
  expect(screen.getByRole("dialog")).toHaveTextContent("Home")
})

it("stays quiet when the secret store cannot be looked through", async () => {
  jest.mocked(listStrandedGithubCredentials).mockRejectedValue(new Error("locked"))
  await show()
  expect(screen.queryByText(/no account/)).not.toBeInTheDocument()
  expect(screen.getByText("detail of octo")).toBeInTheDocument()
})

it("leads from an account to a new subscription for it", async () => {
  const { rerender } = await show()
  act(() => mockDetail!.onSubscribe())
  expect(onNavigate).toHaveBeenCalledWith({ tab: "subscriptions", integrationAccountId: "a1" })
  rerender(<IntegrationsConsole tab="subscriptions" onNavigate={onNavigate} />)
  expect(mockPanel).toMatchObject({ adding: "a1", runsHere: true })
  act(() => mockPanel!.onAddingChange(undefined))
  expect(mockPanel!.adding).toBeUndefined()
})

it("counts what waits for a person and keeps it apart from what runs or is over", async () => {
  const showMore = jest.fn()
  mockData = {
    ...some,
    waitingJobs: { ...jobs([{ id: "ask", status: "awaiting_approval" }], 41), showMore },
    jobsUnderway: jobs([{ id: "run", status: "running" }]),
    finishedJobs: jobs([{ id: "done", status: "succeeded" }]),
  }
  await show({ tab: "approvals" })
  expect(screen.getByRole("tab", { name: /^Approvals and jobs/ })).toHaveTextContent("41")
  expect(screen.getByRole("tab", { name: "Subscriptions" })).toBeInTheDocument()
  const parts = screen.getAllByRole("region").map((part) => part.children[1].textContent)
  expect(parts.slice(0, 3)).toEqual(["ask", "run", "done"])
  fireEvent.click(screen.getByRole("button", { name: "Show more" }))
  expect(showMore).toHaveBeenCalled()
})

it("has one page heading and changes tabs through the address", async () => {
  await show({ integrationAccountId: "a2" })
  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1)
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Log" }), { button: 0 })
  await waitFor(() =>
    expect(onNavigate).toHaveBeenCalledWith({ tab: "audit", integrationAccountId: "a2" })
  )
})

describe("where integrations cannot run", () => {
  beforeEach(() => {
    mockPlatform = "web"
  })

  it("says where they live instead of showing empty tabs", async () => {
    mockShown = []
    mockData = nothing
    await show()
    expect(screen.getByTestId("integrations-unsupported")).toBeInTheDocument()
    expect(screen.queryByRole("tab")).not.toBeInTheDocument()
    expect(screen.queryByTestId("integrations-connect")).not.toBeInTheDocument()
  })

  it("keeps what is recorded here readable, with nothing to press", async () => {
    await show()
    expect(screen.getByText("Integration management requires the desktop app.")).toBeInTheDocument()
    expect(mockDetail!.runsHere).toBe(false)
    expect(screen.queryByTestId("integrations-connect")).not.toBeInTheDocument()
  })
})
