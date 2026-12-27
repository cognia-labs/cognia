import { getHostAuthSession } from "@/lib/plugin/api/auth-api"
import { checkIntegrationAccountHealth } from "@/lib/integrations/providers"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { selectOption } from "@/lib/testing/select-option"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { IntegrationAccountControlsProps } from "./account-controls"
import type { EventRecipientsPreviewProps } from "./event-recipients-preview"
import type { FailedEventDeliveriesProps } from "./failed-event-deliveries"
import { IntegrationsHub } from "./integrations-hub"
import { createAuthConnectionsAPI } from "@/lib/plugin/auth/connections-api"
import { createIntegrationsAPI } from "@/lib/plugin/api/integrations-api"
import { feishuCalendarIntegration } from "@/plugins/feishu-calendar/src/index"
jest.mock("@/lib/plugin/auth/connections-api", () => ({ createAuthConnectionsAPI: jest.fn() }))
jest.mock("@/lib/plugin/api/integrations-api", () => ({ createIntegrationsAPI: jest.fn() }))

let mockPlatform = "tauri"
let mockHasEntries = true
let mockAccounts: unknown[] = []
let mockEntries: unknown[] | undefined
let mockJobs: unknown[] = []
let mockFinishedJobs: unknown[] = []
let mockAudit: unknown[] = []
let mockShowMore: (() => void) | undefined
const mockApproveJob = jest.fn()

const mockAddSubscription = jest.fn()
const mockJoinEndpoint = jest.fn()
const mockCreateAccount = jest.fn()

jest.mock("@/lib/plugin/api/auth-api", () => ({ getHostAuthSession: jest.fn() }))

jest.mock("@/lib/integrations/ingress-client", () => ({
  ...jest.requireActual("@/lib/integrations/ingress-client"),
  getIntegrationIngressPublicUrl: async (routeId: string) =>
    `http://127.0.0.1:4455/integration/${routeId}`,
}))
jest.mock("@/lib/integrations/subscription-setup", () => ({
  ...jest.requireActual("@/lib/integrations/subscription-setup"),
  addIntegrationSubscription: (...args: unknown[]) => mockAddSubscription(...args),
}))
jest.mock("@/lib/integrations/github-app-endpoint", () => ({
  joinGithubAppEndpoint: (...args: unknown[]) => mockJoinEndpoint(...args),
}))
jest.mock("@/lib/integrations/providers", () => ({
  checkIntegrationAccountHealth: jest.fn(),
  listIntegrationResources: jest.fn(),
}))
jest.mock("@/lib/db/integrations", () => ({
  ...jest.requireActual("@/lib/db/integrations"),
  createIntegrationAccount: (...args: unknown[]) => mockCreateAccount(...args),
}))

jest.mock("./use-integrations-data", () => ({
  useIntegrationsData: () => ({
    accounts: mockAccounts,
    subscriptions: [],
    openJobs: mockJobs,
    finishedJobs: mockFinishedJobs,
    showMoreFinishedJobs: mockShowMore,
    audit: mockAudit,
    nothingRecorded: mockAccounts.length + mockJobs.length + mockAudit.length === 0,
  }),
}))
let mockFailedProps: FailedEventDeliveriesProps | undefined
jest.mock("./failed-event-deliveries", () => ({
  FailedEventDeliveries: (props: FailedEventDeliveriesProps) => {
    mockFailedProps = props
    return null
  },
}))
let mockPreviewProps: EventRecipientsPreviewProps | undefined
jest.mock("./event-recipients-preview", () => ({
  EventRecipientsPreview: (props: EventRecipientsPreviewProps) => {
    mockPreviewProps = props
    return null
  },
}))
let mockControls: IntegrationAccountControlsProps[] = []
jest.mock("./account-controls", () => ({
  IntegrationAccountControls: (props: IntegrationAccountControlsProps) => {
    mockControls.push(props)
    return null
  },
}))
let mockDeadLettersAccount: { id: string } | undefined
jest.mock("./ingress-dead-letters", () => ({
  IngressDeadLetters: ({ account }: { account?: { id: string } }) => {
    mockDeadLettersAccount = account
    return null
  },
}))
jest.mock("@/lib/integrations/action-runner", () => ({
  ...jest.requireActual("@/lib/integrations/action-runner"),
  approveIntegrationActionJob: (...args: unknown[]) => mockApproveJob(...args),
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  detectPlatform: () => mockPlatform,
}))
jest.mock("./account-outbound-recipients", () => ({
  IntegrationAccountOutboundRecipients: ({ account }: { account: { id: string } }) => (
    <div data-testid={`account-recipients-${account.id}`} />
  ),
}))
jest.mock("@/lib/integrations/registry", () => ({
  getIntegrationRegistryRevision: () => 1,
  subscribeIntegrationRegistry: () => () => undefined,
  listRegisteredIntegrationEntries: () => mockEntries ?? (mockHasEntries ? MOCK_ENTRIES : []),
}))

const MOCK_ENTRIES = [
  {
    pluginId: "demo-delivery",
    definition: {
      id: "demo",
      label: "Demo Delivery",
      description: "Demo integration",
      authStrategies: [
        {
          id: "token",
          type: "personal-access-token",
          label: "Token",
          providerId: "demo-token",
          configSchema: {
            type: "object",
            required: ["token"],
            properties: {
              token: { type: "string", format: "secret" },
              hostUrl: { type: "string", title: "Enterprise server URL" },
            },
          },
        },
        {
          id: "pat",
          type: "personal-access-token",
          label: "Advanced token",
          providerId: "demo-pat",
        },
      ],
      resourceKinds: ["workspace"],
      eventTypes: [{ id: "issue.created", label: "Issue created" }],
      actions: [
        {
          id: "issue.create",
          label: "Create issue",
          risk: "write",
          inputSchema: { type: "object" },
          idempotency: "supported",
          handler: "createIssue",
        },
      ],
    },
  },
]

beforeEach(() => {
  mockPlatform = "tauri"
  mockHasEntries = true
  mockAccounts = []
  mockEntries = undefined
  mockJobs = []
  mockFinishedJobs = []
  mockAudit = []
  mockShowMore = undefined
  mockControls = []
  mockDeadLettersAccount = undefined
  jest.clearAllMocks()
})

it("admits the person's account setup and health check only in the Host submit action", async () => {
  jest.mocked(getHostAuthSession).mockResolvedValueOnce({
    id: "host-connection",
    accessToken: "test-token",
    account: { id: "person", label: "Person" },
    scopes: [],
  })
  mockCreateAccount.mockResolvedValueOnce({ id: "new-account" })
  render(<IntegrationsHub />)
  await selectOption(screen.getByLabelText("Integration"), "demo-delivery:demo")
  fireEvent.click(screen.getByRole("button", { name: /Token Recommended/ }))
  fireEvent.change(screen.getByLabelText("Personal access token"), {
    target: { value: "test-token" },
  })
  fireEvent.click(screen.getByRole("button", { name: "Validate and add" }))
  await waitFor(() =>
    expect(getHostAuthSession).toHaveBeenCalledWith(
      "demo-token",
      [],
      { createIfNone: true, forceNewSession: true, configuration: { token: "test-token" } },
      { localAuthorization: LOCAL_PERSON_RUN }
    )
  )
  await waitFor(() =>
    expect(checkIntegrationAccountHealth).toHaveBeenCalledWith("demo-delivery", "new-account", {
      localAuthorization: LOCAL_PERSON_RUN,
    })
  )
  expect(mockJoinEndpoint).toHaveBeenCalledWith({ id: "new-account" })
})

describe("connection service consumers", () => {
  const account = {
    id: "calendar-account",
    pluginId: "feishu-calendar",
    integrationId: "feishu-calendar",
    connectionId: "calendar-ref",
    label: "Work calendar",
    enabled: true,
    health: "degraded",
    status: { code: "consumer-grant-required" },
  }
  it("labels inactive calendar features and connection recovery reasons", async () => {
    mockEntries = [{ pluginId: "feishu-calendar", definition: feishuCalendarIntegration }]
    mockAccounts = [account]
    await act(async () => {
      render(<IntegrationsHub />)
    })
    expect(screen.getByRole("status")).toHaveTextContent("Review read access to resume sync")
    expect(screen.getAllByRole("note")).toHaveLength(2)
    expect(screen.getByText(/Read-only: recurring exceptions/)).toBeInTheDocument()
    expect(screen.getByText(/Unsupported: native push/)).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /exception|push/i })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Review write access" })).toBeEnabled()
  })

  it("uses the Host picker without credential fields and consents reads and writes separately", async () => {
    mockEntries = [{ pluginId: "feishu-calendar", definition: feishuCalendarIntegration }]
    mockAccounts = [account]
    const get = jest.fn(async () => ({ ref: "calendar-ref" }))
    const requestGrant = jest.fn(async () => ({ granted: true }))
    const health = jest.fn()
    jest.mocked(createAuthConnectionsAPI).mockReturnValue({ get, requestGrant } as never)
    jest
      .mocked(createIntegrationsAPI)
      .mockReturnValue({ listAccounts: async () => [account], checkAccountHealth: health } as never)
    render(<IntegrationsHub />)
    await selectOption(screen.getByLabelText("Integration"), "feishu-calendar:feishu-calendar")
    fireEvent.click(screen.getByRole("button", { name: /Host calendar connection/ }))
    expect(
      screen.queryByLabelText(/App Secret|App ID|redirect URI|Auth provider ID/i)
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Validate and add" }))
    await waitFor(() => expect(health).toHaveBeenCalledTimes(1))
    expect(get).toHaveBeenCalledWith({
      service: "auth.feishu",
      scopes: ["calendar:calendar:readonly"],
      interactive: true,
    })
    expect(requestGrant.mock.calls[0]).toEqual([
      "calendar-ref",
      {
        operations: feishuCalendarIntegration.authStrategies[0].consumerOperations!.read,
        scopes: ["calendar:calendar:readonly"],
      },
    ])
    fireEvent.click(screen.getByRole("button", { name: "Review write access" }))
    await waitFor(() => expect(health).toHaveBeenCalledTimes(2))
    expect(requestGrant.mock.calls[1]).toEqual([
      "calendar-ref",
      {
        operations: feishuCalendarIntegration.authStrategies[0].consumerOperations!.write,
        scopes: ["calendar:calendar"],
      },
    ])
  })
})

describe("approvals and jobs", () => {
  const job = (over: Record<string, unknown> = {}) => ({
    id: "job-1",
    pluginId: "github-delivery",
    integrationId: "github",
    accountId: "acc-gh",
    actionId: "commentPr",
    input: {},
    status: "awaiting_approval",
    risk: "write",
    attempts: 0,
    maxAttempts: 5,
    source: "chat",
    createdAt: "2026-10-25T00:00:00.000Z",
    updatedAt: "2026-10-25T00:00:00.000Z",
    ...over,
  })

  it("lists what each job is about to do, and answers it as a person", async () => {
    mockEntries = [
      {
        ...GITHUB_ENTRY,
        definition: {
          ...GITHUB_ENTRY.definition,
          actions: [
            {
              id: "commentPr",
              label: "commentPr",
              operationId: "github.commentPr",
              risk: "write",
              scopeSelectors: [{ kind: "repository", jsonPointer: "/repoFullName" }],
            },
          ],
        },
      },
    ]
    mockAccounts = [githubAccount()]
    mockJobs = [job({ input: { repoFullName: "acme/app", prNumber: 7, body: "Looks good" } })]
    render(<IntegrationsHub />)
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Approve: Comment on pull request, github.com/acme/app#7",
      })
    )
    expect(mockApproveJob).toHaveBeenCalledWith("job-1", { actor: "person" })
    expect(screen.getByRole("article")).toHaveTextContent("As octocat")
    expect(screen.getByRole("article")).toHaveTextContent("Looks good")
  })
})

describe("IntegrationsHub history", () => {
  it("offers the next page of finished jobs only when there is one", () => {
    const { unmount } = render(<IntegrationsHub />)
    expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument()
    unmount()
    mockShowMore = jest.fn()
    render(<IntegrationsHub />)
    fireEvent.click(screen.getByRole("button", { name: "Show more" }))
    expect(mockShowMore).toHaveBeenCalledTimes(1)
  })

  it("names an event nobody took as skipped, not as a success", () => {
    mockAudit = [
      { id: "a1", kind: "event.issue.created", outcome: "skipped", createdAt: "2026-10-25" },
    ]
    render(<IntegrationsHub />)
    expect(screen.getByText(/^Skipped ·/)).toBeInTheDocument()
  })

  it("names a failed event's type and inbox view the way the forms do", () => {
    mockEntries = [
      {
        ...GITHUB_ENTRY,
        definition: {
          ...GITHUB_ENTRY.definition,
          inboxProjections: [{ id: "custom", label: "Custom view", eventTypes: [] }],
        },
      },
    ]
    render(<IntegrationsHub />)
    const event = {
      pluginId: "github-delivery",
      integrationId: "github",
      eventType: "issues.closed",
    } as never
    expect(mockFailedProps?.eventLabel(event)).toBe("Issue closed")
    expect(mockFailedProps?.inboxViewLabel(event, "issue-thread")).toBe("Issue thread")
    expect(mockFailedProps?.inboxViewLabel(event, "custom")).toBe("Custom view")
    expect(mockFailedProps?.canRetry).toBe(true)
    expect(mockPreviewProps?.eventLabel(event)).toBe("Issue closed")
    expect(mockPreviewProps?.inboxViewLabel(event, "issue-thread")).toBe("Issue thread")
    expect(mockPreviewProps?.accounts).toBe(mockFailedProps?.accounts)
  })
})

const GITHUB_ENTRY = {
  pluginId: "github-delivery",
  definition: {
    id: "github",
    label: "GitHub",
    description: "GitHub",
    authStrategies: [],
    resourceKinds: ["repository"],
    resourceProvider: { handler: "listGithubResources", kinds: ["repository"] },
    eventTypes: [{ id: "issues.closed", label: "issues.closed" }],
    actions: [],
    ingress: {
      normalizer: "normalizeGithub",
      verification: { type: "hmac-sha256", signatureHeader: "x-hub-signature-256" },
    },
  },
}

function githubAccount(over: Record<string, unknown> = {}) {
  return {
    id: "acc-gh",
    pluginId: "github-delivery",
    integrationId: "github",
    providerId: "github-pat",
    authSessionId: "s",
    label: "octocat",
    enabled: true,
    health: "healthy",
    ingressEndpoint: {
      id: "ep",
      accountId: "acc-gh",
      routeId: "route-1",
      secretHandle: "h",
      enabled: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    ...over,
  }
}

describe("unattended repository list (ADR-0239 phase 2)", () => {
  it("is offered on each GitHub account and on no other", () => {
    mockEntries = [GITHUB_ENTRY, ...MOCK_ENTRIES]
    mockAccounts = [
      githubAccount(),
      { ...githubAccount({ id: "acc-demo" }), pluginId: "demo-delivery", integrationId: "demo" },
    ]
    render(<IntegrationsHub />)
    expect(screen.getByTestId("account-recipients-acc-gh")).toBeInTheDocument()
    expect(screen.queryByTestId("account-recipients-acc-demo")).not.toBeInTheDocument()
  })
})

describe("IntegrationsHub webhook delivery", () => {
  it("says the listener is local-only until a public URL is configured", async () => {
    mockEntries = [GITHUB_ENTRY]
    mockAccounts = [githubAccount()]
    render(<IntegrationsHub />)
    expect(
      await screen.findByText("Local listener: http://127.0.0.1:4455/integration/route-1")
    ).toBeInTheDocument()
    expect(screen.getByText(/only accepts connections from this device/)).toBeInTheDocument()
    expect(screen.queryByText(/^Webhook URL:/)).not.toBeInTheDocument()
  })

  it("shows the public delivery URL once one is configured", async () => {
    mockEntries = [GITHUB_ENTRY]
    const account = githubAccount()
    mockAccounts = [
      {
        ...account,
        ingressEndpoint: { ...account.ingressEndpoint, publicBaseUrl: "https://hooks.example.com" },
      },
    ]
    render(<IntegrationsHub />)
    expect(
      await screen.findByText("Webhook URL: https://hooks.example.com/integration/route-1")
    ).toBeInTheDocument()
  })

  it("checks account health with the Host person's explicit admission", async () => {
    mockEntries = [GITHUB_ENTRY]
    mockAccounts = [githubAccount()]
    await act(async () => {
      render(<IntegrationsHub />)
    })
    fireEvent.click(screen.getByRole("button", { name: "Check account health" }))
    expect(checkIntegrationAccountHealth).toHaveBeenCalledWith("github-delivery", "acc-gh", {
      localAuthorization: LOCAL_PERSON_RUN,
    })
  })

  it("subscribes the chosen account through the form", async () => {
    mockEntries = [GITHUB_ENTRY]
    mockAccounts = [githubAccount()]
    mockAddSubscription.mockResolvedValue({
      subscriptionId: "s1",
      remote: { state: "ready", repository: "acme/app" },
    })
    render(<IntegrationsHub />)
    await selectOption(screen.getByRole("combobox", { name: "Account" }), "acc-gh")
    fireEvent.click(screen.getByRole("checkbox", { name: "Issue closed" }))
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add subscription" }))
    })
    expect(mockAddSubscription).toHaveBeenCalledWith(
      expect.objectContaining({
        account: expect.objectContaining({ id: "acc-gh" }),
        definition: (GITHUB_ENTRY as { definition: unknown }).definition,
        eventTypes: ["issues.closed"],
      })
    )
  })
})

describe("account controls and failed deliveries", () => {
  it("gives every account its controls, and the failed deliveries the selected account", async () => {
    mockEntries = [GITHUB_ENTRY]
    mockAccounts = [githubAccount(), githubAccount({ id: "acc-two", label: "hubot" })]
    await act(async () => {
      render(<IntegrationsHub />)
    })
    expect(new Set(mockControls.map(({ account }) => account.id))).toEqual(
      new Set(["acc-gh", "acc-two"])
    )
    expect(mockControls.every(({ runsHere }) => runsHere)).toBe(true)
    expect(mockDeadLettersAccount).toBeUndefined()

    await selectOption(screen.getByRole("combobox", { name: "Account" }), "acc-two")
    expect(mockDeadLettersAccount?.id).toBe("acc-two")
    await selectOption(screen.getByRole("combobox", { name: "Account" }), "")
    expect(mockDeadLettersAccount).toBeUndefined()
  })
})

describe("IntegrationsHub", () => {
  it("renders registered Marketplace integrations and host-owned management sections", () => {
    render(<IntegrationsHub />)
    expect(screen.getByRole("heading", { name: "Integrations" })).toBeInTheDocument()
    expect(screen.getAllByText("Demo Delivery")).not.toHaveLength(0)
    expect(screen.getByText("Accounts")).toBeInTheDocument()
    expect(screen.getByText("Subscriptions")).toBeInTheDocument()
    expect(screen.getByText("Approvals and jobs")).toBeInTheDocument()
    expect(screen.getByText("Audit")).toBeInTheDocument()
  })

  it("gives the page one h1 and each management section a real h2", () => {
    // The four sections used to be `<Card>`s whose titles were spans wearing
    // `role="heading"`, and the page title was a hand-rolled <h1> in the
    // scroll body rather than the shared header band. The outline is what a
    // screen reader navigates by, so it is pinned here.
    render(<IntegrationsHub />)
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1)
    const sections = screen
      .getAllByRole("heading", { level: 2 })
      .map((node) => node.textContent?.trim())
    expect(sections).toEqual(["Accounts", "Subscriptions", "Approvals and jobs", "Audit"])
  })

  it("guides authentication configuration instead of asking for raw provider IDs", async () => {
    render(<IntegrationsHub />)
    await selectOption(screen.getByLabelText("Integration"), "demo-delivery:demo")
    expect(screen.getByRole("button", { name: /Token Recommended/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Advanced token Advanced/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: /Token Recommended/ }))
    expect(screen.getByLabelText("Personal access token")).toHaveAttribute("type", "password")
    expect(screen.queryByPlaceholderText("Auth provider ID")).not.toBeInTheDocument()
  })

  it("offers the enterprise server field and says that leaving it empty is fine", async () => {
    // ADR-0176. The one field here where blank is the common, correct answer.
    // A bare label cannot say so, and a user who types github.com into it has
    // been given a worse account than one who left it alone.
    render(<IntegrationsHub />)
    await selectOption(screen.getByLabelText("Integration"), "demo-delivery:demo")
    fireEvent.click(screen.getByRole("button", { name: /Token Recommended/ }))

    const field = screen.getByLabelText("Enterprise server URL")
    expect(field).toHaveAttribute("type", "text")
    expect(field).not.toBeRequired()
    expect(screen.getByText(/Leave empty for github\.com/)).toBeInTheDocument()
  })

  it("points at the marketplace instead of an account form with nothing to pick", () => {
    mockHasEntries = false
    render(<IntegrationsHub />)
    expect(screen.getByRole("link", { name: "Browse plugins" })).toHaveAttribute(
      "href",
      "/plugins?section=discover"
    )
    expect(screen.queryByLabelText("Integration")).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Validate and add" })).not.toBeInTheDocument()
    expect(screen.getByText("Install an integration plugin to add an account.")).toBeInTheDocument()
  })

  it("asks for an account before offering a subscription form", () => {
    render(<IntegrationsHub />)
    expect(screen.queryByRole("button", { name: "Add subscription" })).not.toBeInTheDocument()
    expect(
      screen.getByText("Add an account first, then subscribe to its events.")
    ).toBeInTheDocument()
  })

  it("offers the subscription form once an account exists", () => {
    mockAccounts = [
      {
        id: "acc1",
        pluginId: "demo-delivery",
        integrationId: "demo",
        label: "Work",
        enabled: true,
        health: "healthy",
      },
    ]
    render(<IntegrationsHub />)
    expect(screen.getByRole("combobox", { name: "Account" })).toBeEnabled()
    expect(screen.getByRole("button", { name: "Add subscription" })).toBeDisabled()
    // No account picked yet: the events legend waits for one instead of
    // heading an empty list.
    expect(screen.queryByText("Events")).not.toBeInTheDocument()
  })

  // A browser or a phone with nothing recorded gets one statement of where
  // integrations live, not four empty sections under an install card whose
  // plugins cannot be installed here either.
  it("says where integrations live instead of an empty console where they cannot run", () => {
    mockPlatform = "web"
    mockHasEntries = false
    render(<IntegrationsHub />)
    expect(screen.getByTestId("integrations-unsupported")).toHaveTextContent(
      "Integration management requires the desktop app."
    )
    expect(screen.queryByRole("link", { name: "Browse plugins" })).not.toBeInTheDocument()
    expect(screen.queryByRole("heading", { level: 2 })).not.toBeInTheDocument()
  })

  it("keeps anything already recorded reachable, without the install card", () => {
    mockPlatform = "web"
    mockHasEntries = false
    mockAccounts = [
      {
        id: "acc1",
        pluginId: "demo-delivery",
        integrationId: "demo",
        label: "Work",
        enabled: true,
        health: "healthy",
      },
    ]
    render(<IntegrationsHub />)
    expect(screen.queryByTestId("integrations-unsupported")).not.toBeInTheDocument()
    expect(screen.getByText("Integration management requires the desktop app.")).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "Browse plugins" })).not.toBeInTheDocument()
  })

  it("makes the whole account form inert where it cannot be submitted", () => {
    mockPlatform = "web"
    // Something is recorded, so the console renders; its forms stay inert.
    mockAccounts = [
      {
        id: "acc1",
        pluginId: "demo-delivery",
        integrationId: "demo",
        label: "Work",
        enabled: true,
        health: "healthy",
      },
    ]
    render(<IntegrationsHub />)
    expect(screen.getByText("Integration management requires the desktop app.")).toBeInTheDocument()
    expect(screen.getByLabelText("Integration")).toBeDisabled()
    expect(screen.getByLabelText("Account label")).toBeDisabled()
    expect(screen.getByRole("button", { name: "Validate and add" })).toBeDisabled()
  })

  it("names the authentication step only once an integration is picked", async () => {
    render(<IntegrationsHub />)
    expect(screen.queryByText("Authentication method")).not.toBeInTheDocument()
    await selectOption(screen.getByLabelText("Integration"), "demo-delivery:demo")
    expect(screen.getByText("Authentication method")).toBeInTheDocument()
  })
})
