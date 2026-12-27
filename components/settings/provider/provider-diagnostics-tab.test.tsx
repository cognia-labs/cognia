/** @jest-environment jsdom */

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import { resolveProviderBalanceSource } from "@/lib/provider-diagnostics/balance"
import { ProviderDiagnosticError } from "@/lib/provider-diagnostics/error"

import type { ManagedModel } from "./managed-models"
import { ProviderDiagnosticsTab } from "./provider-diagnostics-tab"

const models = (...ids: string[]): ManagedModel[] =>
  ids.map((id) => ({ id, name: id, origin: "listed", usable: true, metadata: {} }))

const save = jest.fn(async (_patch?: unknown): Promise<void> => undefined)
const resolveTargets = jest.fn()
const startJob = jest.fn(async (_input?: unknown): Promise<unknown> => ({ status: "completed" }))
const cancelJob = jest.fn()
const mockProxyFetch = jest.fn()
const mockApplyEndpoint = jest.fn()
const mockRollbackEndpoint = jest.fn()
const mockRemote = {
  config: null as unknown,
  start: jest.fn(),
  cancel: jest.fn(),
  status: jest.fn(),
}

const OPENAI = {
  providerId: "openai",
  enabled: true,
  apiKey: "secret",
  baseURL: "https://api.openai.com/v1",
  defaultModel: "gpt-5.4",
}
let mockSettings: Record<string, unknown> = {}
/** Records on top of the empty database. */
let mockRecords: Record<string, unknown> = {}

jest.mock("dexie-react-hooks", () => ({
  useLiveQuery: (_query: unknown, _deps: unknown, initial: unknown) => initial,
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key}:${JSON.stringify(values)}` : key,
}))

jest.mock("@/stores/settings", () => ({
  useSettingsStore: (selector: (state: unknown) => unknown) =>
    selector({
      settings: {
        id: "singleton",
        ...mockSettings,
      },
      save: (edit: unknown) => save(typeof edit === "function" ? edit(mockSettings) : edit),
    }),
}))

jest.mock("@/hooks/provider/use-provider-diagnostics-data", () => {
  const actual = jest.requireActual<
    typeof import("@/hooks/provider/use-provider-diagnostics-data")
  >("@/hooks/provider/use-provider-diagnostics-data")
  return {
    useProviderDiagnosticsData: (providerId: string) => ({
      ...actual.useProviderDiagnosticsData(providerId),
      ...mockRecords,
    }),
  }
})

jest.mock("@/lib/provider-diagnostics/targets", () => ({
  resolveProviderDiagnosticTargets: (...args: unknown[]) => resolveTargets(args[0]),
}))

jest.mock("@/lib/provider-diagnostics/service", () => ({
  startProviderDiagnosticJob: (...args: unknown[]) => startJob(args[0]),
  cancelProviderDiagnosticJob: (jobId: string) => cancelJob(jobId),
  cancelProviderDiagnosticTarget: jest.fn(),
}))

jest.mock("@/lib/provider-diagnostics/endpoints", () => {
  const actual = jest.requireActual("@/lib/provider-diagnostics/endpoints")
  return {
    ...actual,
    applyProviderEndpoint: (...args: unknown[]) => mockApplyEndpoint(...args),
    rollbackProviderEndpoint: (...args: unknown[]) => mockRollbackEndpoint(...args),
  }
})

jest.mock("@/lib/network/proxy-fetch", () => ({
  proxyFetch: (...args: unknown[]) => mockProxyFetch(...args),
}))

jest.mock("@/lib/tauri/transport-companion", () => ({
  ...jest.requireActual("@/lib/tauri/transport-companion"),
  loadCompanionConfig: () => mockRemote.config,
}))

jest.mock("@/lib/provider-diagnostics/remote-client", () => ({
  startRemoteProviderDiagnosticJob: (input: unknown) => mockRemote.start(input),
  cancelRemoteProviderDiagnosticJob: (jobId: string) => mockRemote.cancel(jobId),
  fetchRemoteProviderDiagnosticsStatus: () => mockRemote.status(),
  fetchRemoteProviderDiagnosticsHistory: async () => ({ samples: [], stale: false }),
  getCachedRemoteProviderDiagnosticsStatus: () => null,
  getCachedRemoteProviderDiagnosticsHistory: () => null,
}))

// Radix needs layout APIs jsdom lacks. An option is a button here.
jest.mock("@/components/ui/select", () => {
  const { createContext, useContext } = jest.requireActual<typeof import("react")>("react")
  const Change = createContext<(value: string) => void>(() => undefined)
  const Plain = ({ children }: { children?: React.ReactNode }) => <>{children}</>
  return {
    Select: ({
      children,
      onValueChange,
    }: {
      children: React.ReactNode
      onValueChange: (value: string) => void
    }) => <Change.Provider value={onValueChange}>{children}</Change.Provider>,
    SelectContent: Plain,
    SelectTrigger: Plain,
    SelectValue: () => null,
    SelectItem: function Option({ children, value }: { children: React.ReactNode; value: string }) {
      const change = useContext(Change)
      return (
        <button type="button" onClick={() => change(value)}>
          {children}
        </button>
      )
    },
  }
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

const paidTarget = {
  id: "openai:text",
  providerId: "openai",
  modelId: "gpt-5.4",
  credentialFingerprint: "credential:openai:key:0123456789abcdef",
  endpoint: "https://api.openai.com/v1",
  capability: "text-generation",
  credentials: { protocol: "openai", apiKey: "secret" },
  estimatedMaxCostUsd: 0.01,
  billable: true,
}

const renderTab = () =>
  render(
    <ProviderDiagnosticsTab
      providerId="openai"
      providerName="OpenAI"
      models={models("gpt-5.4")}
      defaultModel="gpt-5.4"
    />
  )
const composer = () => within(screen.getByTestId("diagnostics-run-composer"))
const reviewButton = () => composer().getByRole("button", { name: "composer.reviewRun" })

describe("ProviderDiagnosticsTab", () => {
  beforeEach(() => {
    jest.resetAllMocks()
    save.mockResolvedValue(undefined)
    startJob.mockResolvedValue({ status: "completed" })
    mockRemote.config = null
    mockRecords = {}
    mockSettings = { providerSettings: { openai: OPENAI } }
    resolveTargets.mockResolvedValue([
      {
        id: "openai:probe:primary:endpoint",
        providerId: "openai",
        credentialFingerprint: "credential:openai:primary",
        endpoint: "https://api.openai.com/v1",
        capability: "probe",
        credentials: { protocol: "openai", apiKey: "secret" },
        estimatedMaxCostUsd: 0,
        billable: false,
      },
    ])
  })

  it("renders the responsive control rail and complete result workspaces", () => {
    render(
      <ProviderDiagnosticsTab
        providerId="openai"
        providerName="OpenAI"
        models={models("gpt-5.4")}
        defaultModel="gpt-5.4"
      />
    )

    expect(screen.getByText("summary.title")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "maintenance.title" }))
    expect(screen.getByText("maintenance.unknown")).toBeInTheDocument()
    expect(screen.getAllByTestId("diagnostics-run-composer")).toHaveLength(1)
    expect(screen.getByText("matrix.title")).toBeInTheDocument()
    expect(screen.getByText("balance.title")).toBeInTheDocument()
    expect(screen.getByText("endpoints.title")).toBeInTheDocument()
    expect(screen.getByText("history.title")).toBeInTheDocument()
  })

  it("shows the request/cost confirmation before starting even a free probe", async () => {
    render(
      <ProviderDiagnosticsTab
        providerId="openai"
        providerName="OpenAI"
        models={models("gpt-5.4")}
        defaultModel="gpt-5.4"
      />
    )

    fireEvent.click(screen.getAllByRole("button", { name: "composer.reviewRun" })[0])
    expect(await screen.findByText("confirm.title")).toBeInTheDocument()
    expect(resolveTargets).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "openai", capability: "probe" })
    )

    fireEvent.click(screen.getByRole("button", { name: "confirm.runFree" }))
    await waitFor(() => expect(startJob).toHaveBeenCalled())
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ providerDiagnostics: expect.any(Object) })
    )
  })

  it("asks an embedding run for an embedding model, and keeps the chat model for the others", async () => {
    renderTab()
    const model = () => composer().getByRole("button", { name: /^composer\.model/ })
    fireEvent.click(composer().getByRole("button", { name: "composer.embedding" }))
    expect(model()).toHaveTextContent("text-embedding-3-small")
    fireEvent.click(reviewButton())
    await waitFor(() =>
      expect(resolveTargets).toHaveBeenCalledWith(
        expect.objectContaining({ capability: "embedding", modelIds: ["text-embedding-3-small"] })
      )
    )
    fireEvent.click(await screen.findByRole("button", { name: "confirm.cancel" }))
    fireEvent.click(composer().getByRole("button", { name: "composer.text" }))
    expect(model()).toHaveTextContent(/gpt-5\.4/i)
  })
  it("tells the summary where the row's connection status comes from", () => {
    render(
      <ProviderDiagnosticsTab
        providerId="openai"
        providerName="OpenAI"
        models={models("gpt-5.4")}
        connectionTest={{ success: false, error: "Failed to fetch", testedAt: 1 }}
      />
    )
    expect(screen.getByTestId("diagnostics-summary-connection-test")).toHaveTextContent(
      /Failed to fetch/
    )
  })

  it("asks for a run of what the chats use, and of what was chosen instead", async () => {
    mockSettings = {
      providerSettings: {
        openai: { ...OPENAI, apiKeys: ["pool-a", ""], apiKeyRotationEnabled: true },
      },
    }
    renderTab()
    fireEvent.click(reviewButton())
    await waitFor(() => expect(resolveTargets).toHaveBeenCalledTimes(1))
    expect(resolveTargets).toHaveBeenLastCalledWith(
      expect.objectContaining({ credentialIds: ["chat"], endpoints: undefined })
    )
    fireEvent.click(await screen.findByRole("button", { name: "confirm.cancel" }))

    // A blank pool entry is no key.
    expect(composer().queryByText(/poolCredential.*"index":2/)).not.toBeInTheDocument()
    fireEvent.click(composer().getByText(/poolCredential.*"index":1/))
    fireEvent.click(composer().getByText("https://api.openai.com/v1"))
    fireEvent.click(reviewButton())
    await waitFor(() => expect(resolveTargets).toHaveBeenCalledTimes(2))
    expect(resolveTargets).toHaveBeenLastCalledWith(
      expect.objectContaining({
        credentialIds: ["pool:0"],
        endpoints: ["https://api.openai.com/v1"],
      })
    )
  })

  it("offers the saved key on its own only where the chats may use another one", () => {
    const { unmount } = renderTab()
    expect(composer().queryByText("composer.savedCredential")).not.toBeInTheDocument()
    unmount()
    mockSettings = {
      providerSettings: {
        anthropic: { providerId: "anthropic", enabled: true, apiKey: "secret", defaultModel: "" },
      },
    }
    render(
      <ProviderDiagnosticsTab
        providerId="anthropic"
        providerName="Anthropic"
        models={models("m")}
      />
    )
    expect(composer().getByText("composer.savedCredential")).toBeInTheDocument()
  })

  it("describes and runs the resolved targets, whatever is chosen meanwhile", async () => {
    const paid = deferred<unknown[]>()
    resolveTargets.mockReturnValueOnce(paid.promise)
    renderTab()
    fireEvent.click(composer().getByText("composer.text"))
    fireEvent.click(composer().getByText("composer.precise"))
    fireEvent.click(reviewButton())
    // Back to the free probe while the paid run is still being resolved.
    fireEvent.click(composer().getByText("composer.probe"))
    fireEvent.click(composer().getByText("composer.quick"))
    await act(async () => paid.resolve([paidTarget]))

    expect(await screen.findByRole("button", { name: "confirm.runPaid" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "confirm.runFree" })).not.toBeInTheDocument()
    expect(screen.getByText(/confirm\.description.*"requests":4.*\$0\.040000/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "confirm.runPaid" }))
    await waitFor(() => expect(startJob).toHaveBeenCalledTimes(1))
    expect(startJob).toHaveBeenCalledWith(
      expect.objectContaining({
        capability: "text-generation",
        mode: "precise",
        targets: [paidTarget],
      })
    )
  })

  it("does not let an older, slower review replace the last one", async () => {
    const slow = deferred<unknown[]>()
    resolveTargets.mockReturnValueOnce(slow.promise)
    renderTab()
    fireEvent.click(composer().getByText("composer.text"))
    fireEvent.click(reviewButton())
    fireEvent.click(composer().getByText("composer.probe"))
    fireEvent.click(reviewButton())
    expect(await screen.findByRole("button", { name: "confirm.runFree" })).toBeInTheDocument()
    await act(async () => slow.resolve([paidTarget]))
    expect(screen.getByRole("button", { name: "confirm.runFree" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "confirm.runPaid" })).not.toBeInTheDocument()
  })

  const confirmProbe = async () => {
    fireEvent.click(reviewButton())
    const confirm = await screen.findByRole("button", { name: "confirm.runFree" })
    await act(async () => {
      fireEvent.click(confirm)
    })
  }

  it.each([
    ["the settings cannot be saved", () => save.mockRejectedValueOnce(new Error("disk full"))],
    ["the job does not start", () => startJob.mockRejectedValueOnce(new Error("disk full"))],
  ])("can be run again when %s", async (_case, fail) => {
    fail()
    renderTab()
    await confirmProbe()
    expect(await screen.findByText("disk full")).toBeInTheDocument()
    expect(screen.queryByText("progress.title")).not.toBeInTheDocument()
    expect(reviewButton()).toBeEnabled()

    startJob.mockClear()
    await confirmProbe()
    await waitFor(() => expect(startJob).toHaveBeenCalledTimes(1))
    expect(screen.queryByText("disk full")).not.toBeInTheDocument()
  })

  it("runs until the job settles, also when its record is gone", async () => {
    // `useLiveQuery` answers with no jobs here, as after clearing the history.
    const job = deferred<unknown>()
    startJob.mockReturnValueOnce(job.promise)
    renderTab()
    await confirmProbe()
    expect(await screen.findByText("progress.title")).toBeInTheDocument()
    expect(reviewButton()).toBeDisabled()
    fireEvent.click(screen.getByTestId("diagnostics-cancel-all"))
    expect(cancelJob).toHaveBeenCalledWith((startJob.mock.calls[0][0] as { jobId: string }).jobId)
    await act(async () => job.resolve({ status: "cancelled" }))
    expect(screen.queryByText("progress.title")).not.toBeInTheDocument()
    expect(reviewButton()).toBeEnabled()
  })

  it("explains in words why a run is not possible", async () => {
    resolveTargets.mockRejectedValueOnce(new ProviderDiagnosticError("claude-account", "technical"))
    renderTab()
    fireEvent.click(reviewButton())
    expect(await screen.findByText(/error\.code\.claude-account/)).toBeInTheDocument()
    expect(screen.queryByText("technical")).not.toBeInTheDocument()
  })

  it("compares another server without the key, says so and does not offer to switch", async () => {
    resolveTargets.mockImplementation(
      jest.requireActual("@/lib/provider-diagnostics/targets").resolveProviderDiagnosticTargets
    )
    mockProxyFetch.mockImplementation(async () => new Response("{}", { status: 200 }))
    renderTab()
    fireEvent.change(screen.getByPlaceholderText("endpoints.placeholder"), {
      target: { value: "https://relay.example/v1" },
    })
    fireEvent.click(screen.getByRole("button", { name: /endpoints\.compareFree/ }))
    expect(await screen.findByText(/endpoints\.withoutKey/)).toBeInTheDocument()

    const requests = mockProxyFetch.mock.calls.map(([url, init]) => ({
      url: String(url),
      sent: JSON.stringify(init.headers),
    }))
    expect(requests).toHaveLength(2)
    const relay = requests.find(({ url }) => url.startsWith("https://relay.example/"))!
    expect(relay.sent).not.toContain("secret")
    const official = requests.find(({ url }) => url.startsWith("https://api.openai.com/"))!
    expect(official.sent).toContain("secret")

    expect(screen.getByText("endpoints.needsOwnKey")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "endpoints.apply" })).toBeDisabled()
    // Only one address is left that a paid run could use.
    expect(screen.getByRole("button", { name: "endpoints.comparePaid" })).toBeDisabled()
    // And the composer does not offer the other one.
    expect(composer().queryByText("https://relay.example/v1")).not.toBeInTheDocument()
  })

  it("switches to another path of the same server, and shows why a switch failed", async () => {
    renderTab()
    fireEvent.change(screen.getByPlaceholderText("endpoints.placeholder"), {
      target: { value: "https://api.openai.com/v2" },
    })
    const apply = async () => {
      fireEvent.click(screen.getByRole("button", { name: "endpoints.apply" }))
      const confirm = await screen.findByRole("button", { name: "endpoints.confirmApply" })
      await act(async () => {
        fireEvent.click(confirm)
      })
    }
    mockApplyEndpoint.mockRejectedValueOnce(
      new ProviderDiagnosticError("address-changed", "technical")
    )
    await apply()
    expect(await screen.findByText(/error\.code\.address-changed/)).toBeInTheDocument()

    mockApplyEndpoint.mockResolvedValueOnce({})
    await apply()
    await waitFor(() =>
      expect(screen.queryByText(/error\.code\.address-changed/)).not.toBeInTheDocument()
    )
    expect(mockApplyEndpoint).toHaveBeenLastCalledWith({
      providerId: "openai",
      endpoint: "https://api.openai.com/v2",
      expectedCurrentEndpoint: "https://api.openai.com/v1",
    })
  })

  it("shows why an address could not be put back", async () => {
    mockRecords = {
      endpointChanges: [
        {
          id: "change-1",
          providerId: "openai",
          previousEndpoint: "https://api.openai.com/v0",
          appliedEndpoint: "https://api.openai.com/v1",
          appliedAt: 1,
        },
      ],
    }
    mockRollbackEndpoint.mockRejectedValue(
      new ProviderDiagnosticError("address-changed", "technical")
    )
    renderTab()
    fireEvent.click(screen.getByRole("button", { name: /endpoints\.rollback/ }))
    expect(await screen.findByText(/error\.code\.address-changed/)).toBeInTheDocument()
    expect(mockRollbackEndpoint).toHaveBeenCalledWith("change-1")
  })

  it("does not show the balance of a key that was replaced", () => {
    const row = {
      providerId: "deepseek",
      enabled: true,
      apiKey: "sk-now",
      baseURL: "https://api.deepseek.com",
      defaultModel: "",
    }
    mockSettings = { providerSettings: { deepseek: row } }
    const sourceFor = (token: string) =>
      resolveProviderBalanceSource({
        providerId: "deepseek",
        providerKey: "deepseek",
        baseUrl: row.baseURL,
        token,
        credentialId: "primary",
        label: "key",
      })
    const reading = (token: string, remaining: number) => ({
      id: token,
      providerId: "deepseek",
      sourceId: sourceFor(token).id,
      credentialFingerprint: sourceFor(token).credentialFingerprint,
      amounts: [{ unit: "USD", remaining }],
      fetchedAt: remaining,
      staleAt: remaining,
    })
    const deepseek = (
      <ProviderDiagnosticsTab providerId="deepseek" providerName="DeepSeek" models={models("m")} />
    )
    mockRecords = { balances: [reading("sk-before", 77)] }
    const { rerender } = render(deepseek)
    expect(screen.getByText("balance.noSnapshot")).toBeInTheDocument()
    expect(screen.queryByText(/77/)).not.toBeInTheDocument()

    mockRecords = { balances: [reading("sk-before", 77), reading("sk-now", 55)] }
    rerender(
      <ProviderDiagnosticsTab
        providerId="deepseek"
        providerName="DeepSeek"
        models={models("m", "n")}
      />
    )
    expect(screen.getByText(/55/)).toBeInTheDocument()
    expect(screen.queryByText(/77/)).not.toBeInTheDocument()
  })

  describe("on a paired client", () => {
    const remoteJob = (status: string) => ({
      jobs: [
        {
          id: "remote-1",
          providerId: "openai",
          mode: "quick",
          capability: "probe",
          status,
          targetCount: 1,
          completedCount: 0,
        },
      ],
      balanceSnapshots: [],
      balanceSources: [],
      stale: false,
    })

    beforeEach(() => {
      mockRemote.config = { baseUrl: "https://desktop.example" }
      mockRemote.status.mockResolvedValue({ ...remoteJob("queued"), jobs: [] })
    })

    it("follows the job on the desktop until it ends there, and can cancel it", async () => {
      mockRemote.start.mockResolvedValue({ accepted: true, jobId: "remote-1" })
      renderTab()
      await waitFor(() => expect(mockRemote.status).toHaveBeenCalled())
      mockRemote.status.mockResolvedValue(remoteJob("running"))
      await confirmProbe()
      expect(await screen.findByText("progress.title")).toBeInTheDocument()
      expect(resolveTargets).not.toHaveBeenCalled()
      expect(mockRemote.start).toHaveBeenCalledWith(
        expect.objectContaining({ targets: [{ providerId: "openai", capability: "probe" }] })
      )

      mockRemote.cancel.mockResolvedValue({ cancelled: true })
      mockRemote.status.mockResolvedValue(remoteJob("cancelled"))
      await waitFor(() => expect(screen.getByTestId("diagnostics-cancel-all")).toBeEnabled())
      fireEvent.click(screen.getByTestId("diagnostics-cancel-all"))
      await waitFor(() => expect(screen.queryByText("progress.title")).not.toBeInTheDocument())
      expect(mockRemote.cancel).toHaveBeenCalledWith("remote-1")
      expect(reviewButton()).toBeEnabled()
    })

    it("can be run again when the desktop refuses", async () => {
      mockRemote.start.mockRejectedValue(new Error("desktop is locked"))
      renderTab()
      await confirmProbe()
      expect(await screen.findByText("desktop is locked")).toBeInTheDocument()
      expect(reviewButton()).toBeEnabled()
    })
  })
})
