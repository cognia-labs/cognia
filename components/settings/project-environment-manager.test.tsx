import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { selectOption } from "@/lib/testing/select-option"
import {
  __resetRoutingForTests,
  setActiveRemoteEndpoint,
  setActiveRemoteTransport,
} from "@/lib/tauri/transport-routing"
import type { Transport } from "@/lib/tauri/transport-types"
import type { ProjectEnvironmentsState } from "@/hooks/workspace/use-project-environments"
import type { SetupPlace } from "@/lib/project-environment/setup-reuse"
import type {
  DeleteProjectEnvironmentInput,
  EnvironmentWriteResult,
  SaveProjectEnvironmentInput,
} from "@/lib/db/project-environments"
import type {
  ProjectEnvironment,
  ProjectEnvironmentRun,
} from "@cognia/plugin-contract/types/project-environment"

const retryMock = jest.fn()
let mockStored: ProjectEnvironmentsState
let mockRuns: ProjectEnvironmentRun[] = []
const mockPlaces = jest.fn()
jest.mock("@/hooks/workspace/use-project-environments", () => ({
  useProjectEnvironments: () => mockStored,
  useLastEnvironmentRuns: (_projectId: string, place: SetupPlace) => {
    mockPlaces(place)
    return new Map(
      mockRuns.filter((run) => run.hostKey === place.hostKey).map((run) => [run.environmentId, run])
    )
  },
}))
const saveMock = jest.fn<Promise<EnvironmentWriteResult>, [SaveProjectEnvironmentInput]>()
const deleteMock = jest.fn<Promise<EnvironmentWriteResult>, [DeleteProjectEnvironmentInput]>()
jest.mock("@/lib/workspace/environment-writes", () => ({
  saveEnvironment: (input: SaveProjectEnvironmentInput) => saveMock(input),
  deleteEnvironment: (input: DeleteProjectEnvironmentInput) => deleteMock(input),
}))
const executeMock = jest.fn()
const mockResolveUnchanged = async (input: { environment: Record<string, unknown> }) => ({
  environment: input.environment,
  verdict: { kind: "absent" },
})
const mockResolve = jest.fn(mockResolveUnchanged)
jest.mock("@/lib/project-environment/resolve-environment", () => ({
  resolveEnvironmentForRun: (input: never) => mockResolve(input),
}))
jest.mock("@/lib/project-environment/executor", () => ({
  executeProjectEnvironment: (...args: unknown[]) => executeMock(...args),
}))
// The repository section has its own suite. Here the verdict is a lever: the
// editor has to say what an approved `.cognia/workspace.json` replaces.
let mockVerdict: unknown = { kind: "absent" }
jest.mock("@/hooks/workspace/use-repo-workspace-config", () => ({
  useRepoWorkspaceConfig: () => ({
    verdict: mockVerdict,
    unavailable: null,
    loading: false,
    approving: false,
    approvalKey: null,
    approve: jest.fn(),
    refresh: jest.fn(),
  }),
  useOtherRepositoriesNeedAttention: () => false,
}))
jest.mock("./project-environment-provisioning", () => ({
  ProjectEnvironmentProvisioning: () => <div data-testid="provisioning-probe" />,
}))

// What the Host answers, and what its catalog and the checkout offer.
const mockForecast = jest.fn()
jest.mock("@/hooks/sandbox/use-environment-forecast", () => ({
  useEnvironmentForecast: (...args: unknown[]) => mockForecast(...args),
}))
const mockRuntime = jest.fn()
jest.mock("@/hooks/sandbox/use-project-runtime-environment", () => ({
  useWorkspaceRuntime: (...args: unknown[]) => mockRuntime(...args),
}))
let mockReach = "ok"
jest.mock("@/hooks/sandbox/use-run-host-reach", () => ({
  useRunHostReach: () => ({ origin: { kind: "local" }, reach: mockReach }),
}))
let mockHost = { here: true, name: "This device" }
jest.mock("@/components/project-environment/run-place-text", () => ({
  ...jest.requireActual("@/components/project-environment/run-place-text"),
  useRunHostName: () => mockHost,
}))
let mockPoolHost = true
jest.mock("@/hooks/use-host-profile", () => ({
  ...jest.requireActual("@/hooks/use-host-profile"),
  useCapability: () => mockPoolHost,
}))
jest.mock("./sandbox-management-panels", () => ({ SandboxManagementPanels: () => null }))

import { act } from "react"
import { HostConsentRequiredError, type HostAdminLease } from "@/lib/tauri/admin-lease"
const requestProjectSecretsLeaseMock = jest.fn<Promise<HostAdminLease>, unknown[]>(async () => ({
  token: "lease-remote-1",
  operations: [
    "project_environment_secret_set",
    "project_environment_secret_grant",
    "project_environment_secret_delete",
  ],
  expiresAt: Date.now() + 600_000,
}))
const preflightProjectSecretsMock = jest.fn<
  Promise<Array<{ keyringRef: string; status: string; revision?: string }>>,
  unknown[]
>(async () => [])
const listProjectSecretsMock = jest.fn<
  Promise<Array<{ name: string; revision: string; authorizedWorkspaces: string[] }>>,
  unknown[]
>(async () => [])
const setProjectSecretMock = jest.fn<
  Promise<{ name: string; revision: string; authorizedWorkspaces: string[] }>,
  unknown[]
>(async () => ({
  name: "api_token",
  revision: "rev-1",
  authorizedWorkspaces: ["/repo"],
}))
const grantProjectSecretMock = jest.fn<
  Promise<{ name: string; revision: string; authorizedWorkspaces: string[] }>,
  unknown[]
>(async () => ({
  name: "npm_token",
  revision: "rev-1",
  authorizedWorkspaces: ["/repo"],
}))
const deleteProjectSecretMock = jest.fn<Promise<boolean>, unknown[]>(async () => true)
jest.mock("@/lib/project-environment/project-secrets", () => {
  const actual = jest.requireActual("@/lib/project-environment/project-secrets")
  return {
    ...actual,
    preflightProjectSecrets: (...args: unknown[]) => preflightProjectSecretsMock(...args),
    listProjectSecrets: (...args: unknown[]) => listProjectSecretsMock(...args),
    requestProjectSecretsLease: (...args: unknown[]) => requestProjectSecretsLeaseMock(...args),
    setProjectSecret: (...args: unknown[]) => setProjectSecretMock(...args),
    grantProjectSecret: (...args: unknown[]) => grantProjectSecretMock(...args),
    deleteProjectSecret: (...args: unknown[]) => deleteProjectSecretMock(...args),
  }
})
import { ProjectEnvironmentManager } from "./project-environment-manager"

/** What the workspace's Host keeps. */
function storedEnvironments(
  environments: ProjectEnvironment[],
  defaultEnvironmentId: string | null = null
) {
  mockStored = { status: "ready", environments, defaultEnvironmentId, retry: retryMock }
}

/** The environment the last save sent. */
const savedEnvironment = () => saveMock.mock.calls.at(-1)![0].environment

const lastRun = (overrides: Partial<ProjectEnvironmentRun> = {}): ProjectEnvironmentRun => ({
  id: "run-1",
  environmentId: "env-1",
  projectId: "project-1",
  status: "failed",
  scope: "local",
  executionRoot: "/repo",
  hostKey: "local",
  startedAt: 1,
  completedAt: 2,
  ...overrides,
})

beforeEach(() => {
  __resetRoutingForTests()
  storedEnvironments([])
  mockRuns = []
  retryMock.mockReset()
  saveMock.mockReset().mockImplementation(async ({ environment, baseRevision, ...rest }) => ({
    ok: true,
    environment: {
      ...environment,
      revision: (baseRevision ?? 0) + 1,
      createdAt: 1,
      updatedAt: 2,
    },
    defaultEnvironmentId: rest.defaultEnvironmentId ?? null,
  }))
  deleteMock
    .mockReset()
    .mockResolvedValue({ ok: true, environment: null, defaultEnvironmentId: null })
  executeMock.mockReset().mockResolvedValue({ success: true, bypassed: false })
  mockVerdict = { kind: "absent" }
  mockPoolHost = true
  mockReach = "ok"
  mockHost = { here: true, name: "This device" }
  mockPlaces.mockClear()
  answers({ next: { kind: "off" } })
  mockRuntime.mockReset().mockReturnValue({
    loading: false,
    poolEnabled: true,
    approvals: [],
    declaration: { kind: "absent" },
    busy: false,
    portsAvailable: true,
  })
})

const refreshForecast = jest.fn()
/** What the Host says about every environment, as saved and as edited. */
function answers(forecast?: object) {
  mockForecast.mockReset().mockReturnValue({
    ...(forecast && {
      forecast: { host: { alwaysOn: false, multiTenant: false }, ...forecast },
    }),
    loading: false,
    refresh: refreshForecast,
  })
}

const show = (over: Partial<React.ComponentProps<typeof ProjectEnvironmentManager>> = {}) =>
  render(
    <ProjectEnvironmentManager
      projectId="project-1"
      executionRoot="/repo"
      scope="local"
      {...over}
    />
  )

/** Start a new environment once the page takes input. */
async function startNew() {
  const create = screen.getByRole("button", { name: /New environment/ })
  await waitFor(() => expect(create).toBeEnabled())
  fireEvent.click(create)
  return screen.findByLabelText("Environment name")
}

it("creates a project environment with plain variables and keyring references", async () => {
  show()
  fireEvent.change(await startNew(), { target: { value: "Node" } })
  fireEvent.change(screen.getByLabelText("Setup script"), { target: { value: "pnpm install" } })
  fireEvent.click(screen.getByRole("button", { name: "Add variable" }))
  fireEvent.change(screen.getByLabelText("Variable name"), { target: { value: "NODE_ENV" } })
  fireEvent.change(screen.getByLabelText("Plain value"), { target: { value: "development" } })
  fireEvent.click(screen.getByRole("button", { name: "Add keyring reference" }))
  fireEvent.change(screen.getAllByLabelText("Variable name")[1], {
    target: { value: "TOKEN" },
  })
  fireEvent.change(screen.getByLabelText("Host secret name"), {
    target: { value: "github:pat" },
  })
  fireEvent.click(screen.getByRole("checkbox", { name: "Use as project default" }))
  fireEvent.click(screen.getByRole("button", { name: "Save environment" }))
  await waitFor(() => expect(saveMock).toHaveBeenCalled())
  expect(savedEnvironment()).toMatchObject({
    projectId: "project-1",
    name: "Node",
    variables: { NODE_ENV: "development" },
    keyringReferences: [{ variable: "TOKEN", keyringRef: "github:pat" }],
  })
  // One write says what the environment is and that it is the default.
  expect(saveMock).toHaveBeenCalledTimes(1)
  expect(saveMock).toHaveBeenCalledWith({
    environment: savedEnvironment(),
    baseRevision: null,
    defaultEnvironmentId: savedEnvironment().id,
  })
})

describe("one page and one save", () => {
  const stored: ProjectEnvironment = {
    id: "env-1",
    projectId: "project-1",
    name: "Tools",
    isEnabled: true,
    setupScript: { default: "pnpm install" },
    actions: [],
    variables: {},
    keyringReferences: [],
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  }
  const other = { ...stored, id: "env-2", name: "Other" }
  const save = () => screen.getByRole("button", { name: "Save environment" })
  const chapters = () =>
    screen
      .getAllByTestId(/^project-environment-section-/)
      .map((node) => node.dataset.testid!.replace("project-environment-section-", ""))

  it("puts the chapters in one column, with what all environments share last", async () => {
    storedEnvironments([stored])
    show()
    await screen.findByDisplayValue("Tools")
    expect(chapters()).toEqual([
      "environments",
      "general",
      "runtime",
      "readiness",
      "setup",
      "variables",
      "actions",
      "repo-config",
    ])
    expect(screen.getByTestId("project-environment-manager")).toHaveTextContent(
      "Kept on this computer."
    )
  })

  it("saves where it runs together with everything else", async () => {
    storedEnvironments([stored])
    show()
    fireEvent.change(await screen.findByDisplayValue("Tools"), { target: { value: "Edited" } })
    fireEvent.click(screen.getByRole("radio", { name: "Host process" }))
    expect(screen.getByTestId("project-environment-unsaved")).toHaveTextContent(
      /^2 changes: Environment name, Where it runs$/
    )
    fireEvent.click(save())
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))
    const { runtime, name } = savedEnvironment()
    expect(name).toBe("Edited")
    expect(runtime).toMatchObject({ target: { kind: "process" }, source: { kind: "auto" } })
    expect(runtime!.updatedAt).toBeGreaterThan(0)
  })

  it("reviews the chosen Dev Container before anything is saved", async () => {
    const path = ".devcontainer/python/devcontainer.json"
    const file = {
      path: `/repo/${path}`,
      relativePath: path,
      file: "devcontainer",
      contents: "{}",
      bytesSha256: "b".repeat(64),
    }
    mockRuntime.mockReturnValue({
      ...mockRuntime(),
      files: { files: [file], searched: [] },
    })
    answers({
      next: {
        kind: "refused",
        code: "environment_approval_pending",
        detail: { path },
        notices: [],
      },
    })
    storedEnvironments([
      {
        ...stored,
        runtime: { target: { kind: "auto" }, source: { kind: "auto" }, updatedAt: 1 },
      },
    ])
    show()
    await screen.findByDisplayValue("Tools")
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Image" }), { key: "ArrowDown" })
    fireEvent.click(screen.getByRole("option", { name: `Dev Container: ${path}` }))
    const source = { kind: "devcontainer", path }
    expect(mockRuntime).toHaveBeenLastCalledWith("project-1", "/repo", true, source)
    const asked = mockForecast.mock.calls.filter(([, request]) => request?.draft)
    expect(asked.at(-1)![1].draft.runtime.source).toEqual(source)
    expect(saveMock).not.toHaveBeenCalled()
    fireEvent.click(save())
    await waitFor(() => expect(savedEnvironment().runtime!.source).toEqual(source))
  })

  it("has nothing to save once the choice is taken back", async () => {
    storedEnvironments([stored])
    show()
    await screen.findByDisplayValue("Tools")
    expect(save()).toBeDisabled()
    fireEvent.click(screen.getByRole("radio", { name: "Host process" }))
    expect(save()).toBeEnabled()
    fireEvent.click(screen.getByRole("radio", { name: "Follow the Host" }))
    expect(save()).toBeDisabled()
    expect(screen.queryByTestId("project-environment-unsaved")).toBeNull()
  })

  it("does not save a process of the Host together with a required isolation", async () => {
    storedEnvironments([
      {
        ...stored,
        runtime: {
          target: { kind: "process" },
          source: { kind: "auto" },
          isolationMinimum: "vm",
          updatedAt: 1,
        },
      },
    ])
    show()
    fireEvent.change(await screen.findByDisplayValue("Tools"), { target: { value: "Edited" } })
    expect(save()).toBeDisabled()
    expect(screen.getByTestId("project-environment-unsaved")).toHaveTextContent(/isolation/)
  })

  it("asks the Host about the edits, in the conversation's folder", async () => {
    storedEnvironments([stored])
    show({ sessionId: "s", scope: "managedWorktree", executionRoot: "/copy" })
    await screen.findByDisplayValue("Tools")
    fireEvent.click(screen.getByRole("radio", { name: "Host process" }))
    const about = mockForecast.mock.calls.filter(([, request]) => request?.draft).at(-1)!
    expect(about[0]).toBe("project-1\0env-1")
    expect(about[1]).toMatchObject({
      projectId: "project-1",
      sessionId: "s",
      environment: { kind: "environment", environmentId: "env-1" },
      draft: { runtime: { target: { kind: "process" } } },
    })
    // The setups shown are those of the same folder.
    expect(mockPlaces).toHaveBeenLastCalledWith({
      hostKey: "local",
      executionRoot: "/copy",
      scope: "managedWorktree",
    })
  })

  it("names no stored environment for one that was never saved", async () => {
    show()
    await startNew()
    const about = mockForecast.mock.calls.filter(([, request]) => request?.draft).at(-1)!
    expect(about[1]).not.toHaveProperty("environment")
  })

  it("leads with four cells that jump to what explains them", async () => {
    const jump = jest.fn()
    Element.prototype.scrollIntoView = function (this: Element) {
      jump(this.id)
    }
    answers({
      next: { kind: "refused", code: "sandbox_pool_disabled", notices: [] },
      instances: { running: 0, outdated: 0, waiting: 0 },
      setup: { status: "succeeded", startedAt: 5 },
    })
    storedEnvironments([stored])
    show()
    await screen.findByDisplayValue("Tools")
    const cell = (id: string) => screen.getByTestId(`environment-stat-${id}`)
    expect(cell("next")).toHaveTextContent("StopsNext run")
    expect(cell("copy")).toHaveTextContent("ReadyWorking copy")
    expect(cell("image")).toHaveTextContent("Not decidedImage")
    expect(cell("instance")).toHaveTextContent("Will not startInstance")
    fireEvent.click(cell("next"))
    fireEvent.click(cell("instance"))
    expect(jump.mock.calls.flat()).toEqual([
      "project-environment-section-runtime",
      "project-environment-section-readiness",
    ])
  })

  it("explains itself where no Host runs anything", async () => {
    mockPoolHost = false
    storedEnvironments([stored])
    show()
    await screen.findByDisplayValue("Tools")
    expect(screen.queryByTestId("project-environment-strip")).toBeNull()
    expect(screen.queryByTestId("project-environment-place")).toBeNull()
    expect(chapters()).not.toContain("readiness")
    expect(mockForecast.mock.calls.every(([, request]) => request === null)).toBe(true)
    expect(mockRuntime).toHaveBeenLastCalledWith("project-1", "/repo", false, undefined)
  })

  it("says from a device that the Host has to approve", async () => {
    mockHost = { here: false, name: "mac-mini" }
    storedEnvironments([stored])
    show()
    await screen.findByDisplayValue("Tools")
    expect(screen.getByRole("button", { name: "Save after Host approval" })).toBeInTheDocument()
    expect(screen.getByText(/Kept on mac-mini\./)).toBeInTheDocument()
  })

  it("can only be read while the Host cannot be reached", async () => {
    mockHost = { here: false, name: "mac-mini" }
    mockReach = "unreachable"
    storedEnvironments([stored, other])
    show()
    expect(await screen.findByLabelText("Environment name")).toBeDisabled()
    expect(screen.getByTestId("project-environment-read-only")).toHaveTextContent(
      /^Cannot reach mac-mini\./
    )
    for (const radio of screen.getAllByRole("radio")) expect(radio).toBeDisabled()
    expect(screen.queryByTestId("project-environment-actions")).toBeNull()
    expect(screen.getByRole("button", { name: /New environment/ })).toBeDisabled()
    fireEvent.click(screen.getByTestId("project-environment-row-env-2"))
    expect(await screen.findByDisplayValue("Other")).toBeDisabled()
  })

  it("asks what new conversations use before the default is switched off", async () => {
    storedEnvironments([stored, other], "env-1")
    show()
    await screen.findByDisplayValue("Tools")
    fireEvent.click(screen.getByRole("switch", { name: "Enabled" }))
    expect(save()).toBeDisabled()
    expect(screen.getByTestId("project-environment-unsaved")).toHaveTextContent(/turn “Tools” off/)
    expect(screen.queryByRole("checkbox", { name: "Use as project default" })).toBeNull()
    fireEvent.keyDown(screen.getByRole("combobox", { name: "New conversations use" }), {
      key: "ArrowDown",
    })
    fireEvent.click(screen.getByRole("option", { name: "Other" }))
    fireEvent.click(save())
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1))
    expect(saveMock.mock.calls[0][0]).toMatchObject({
      environment: { isEnabled: false },
      defaultEnvironmentId: "env-2",
    })
  })

  it("shows the newest setup, whoever ran it", async () => {
    storedEnvironments([stored])
    mockRuns = [lastRun({ startedAt: 10, completedAt: 20 })]
    answers({ next: { kind: "off" }, setup: { status: "succeeded", startedAt: 25 } })
    show()
    expect(await screen.findByTestId("readiness-copy")).toHaveTextContent("Ready")
    expect(screen.getByRole("button", { name: "Run setup" })).toBeInTheDocument()
  })

  it("keeps saying why the tools were left out when there was nothing else to run", async () => {
    executeMock.mockResolvedValue({
      success: true,
      bypassed: false,
      nothingToRun: true,
      notices: ["miseNotApproved"],
    })
    storedEnvironments([{ ...stored, setupScript: { default: "" } }])
    show()
    await screen.findByDisplayValue("Tools")
    expect(screen.getByTestId("readiness-copy")).toHaveTextContent("Not needed")
    fireEvent.click(screen.getByRole("button", { name: "Run setup" }))
    expect(await screen.findByText(/There is no setup to run\. No command/)).toBeInTheDocument()
    expect(screen.getByTestId("project-environment-notice-miseNotApproved")).toBeInTheDocument()
  })

  it("lists the repository's configuration while it waits, with the way to it", async () => {
    mockVerdict = {
      kind: "unapproved",
      digest: "d",
      config: {
        version: 1,
        roots: [],
        defaults: { execution: "local", base: { kind: "localHead" } },
        setup: { default: "make setup" },
        actions: [],
        variables: {},
        sparsePaths: [],
        cacheLinks: [],
        include: [],
        requiredSecrets: [],
        capabilities: {},
      },
    }
    storedEnvironments([stored])
    show()
    expect(await screen.findByTestId("readiness-config-pending")).toHaveTextContent(
      /\.cognia\/workspace\.json is not approved/
    )
  })
})

describe("setup reuse", () => {
  const stored = {
    id: "env-1",
    projectId: "project-1",
    name: "Node",
    isEnabled: true,
    setupScript: { default: "pnpm install" },
    actions: [],
    variables: {},
    keyringReferences: [],
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  }

  it("saves a reuse declaration with blank lines dropped", async () => {
    storedEnvironments([stored])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByDisplayValue("Node")

    fireEvent.click(screen.getByRole("switch", { name: "Reuse setup when nothing changed" }))
    fireEvent.change(screen.getByLabelText("Input files (one per line)"), {
      target: { value: "pnpm-lock.yaml\n\n" },
    })
    fireEvent.change(screen.getByLabelText("Required outputs (one per line)"), {
      target: { value: " node_modules " },
    })
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }))

    await waitFor(() => expect(saveMock).toHaveBeenCalled())
    expect(savedEnvironment()).toMatchObject({
      setupReuse: { enabled: true, inputs: ["pnpm-lock.yaml"], outputs: ["node_modules"] },
    })
  })

  it("saves an environment that never opted in without a declaration", async () => {
    storedEnvironments([stored])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    fireEvent.change(await screen.findByDisplayValue("Node"), { target: { value: "Node 22" } })

    fireEvent.click(screen.getByRole("button", { name: "Save environment" }))

    await waitFor(() => expect(saveMock).toHaveBeenCalled())
    expect(savedEnvironment()).not.toHaveProperty("setupReuse")
    expect(savedEnvironment()).not.toHaveProperty("runtime")
  })

  it("translates bootstrap validation from a manual initialization result", async () => {
    executeMock.mockResolvedValueOnce({
      success: false,
      bypassed: false,
      error: "Invalid bootstrap Agent configuration: checks",
      bootstrapValidationCode: "checks",
    })
    storedEnvironments([stored])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByDisplayValue("Node")
    fireEvent.click(screen.getByRole("button", { name: "Run setup" }))
    await waitFor(() => expect(executeMock).toHaveBeenCalled())
    expect(screen.queryByText(/Invalid bootstrap Agent configuration/)).not.toBeInTheDocument()
    expect(screen.getByText(/readiness check/i)).toBeInTheDocument()
  })

  it("runs a setup again once the Host has approved this device", async () => {
    executeMock
      .mockResolvedValueOnce({
        success: false,
        bypassed: false,
        error: "REMOTE_CONSENT_REQUIRED",
        needsApproval: new HostConsentRequiredError("REMOTE_CONSENT_REQUIRED", "K7Q2"),
      })
      .mockResolvedValueOnce({ success: true, bypassed: false })
    storedEnvironments([stored])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByDisplayValue("Node")
    fireEvent.click(screen.getByRole("button", { name: "Run setup" }))
    expect(await screen.findByTestId("host-approval-notice")).toHaveTextContent("K7Q2")
    expect(screen.queryByText(/REMOTE_CONSENT_REQUIRED/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "I approved it, continue" }))
    await waitFor(() => expect(executeMock).toHaveBeenCalledTimes(2))
    expect(executeMock.mock.calls[1][0]).toMatchObject({ environment: { id: "env-1" } })
    await waitFor(() =>
      expect(screen.queryByTestId("host-approval-notice")).not.toBeInTheDocument()
    )
  })

  it("forgets a run that waits for approval when another environment is opened", async () => {
    executeMock.mockResolvedValueOnce({
      success: false,
      bypassed: false,
      needsApproval: new HostConsentRequiredError("REMOTE_CONSENT_REQUIRED", "K7Q2"),
    })
    storedEnvironments([stored, { ...stored, id: "env-2", name: "Other" }])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByDisplayValue("Node")
    fireEvent.click(screen.getByRole("button", { name: "Run setup" }))
    await screen.findByTestId("host-approval-notice")
    fireEvent.click(screen.getByText("Other"))
    await screen.findByDisplayValue("Other")
    expect(screen.queryByTestId("host-approval-notice")).not.toBeInTheDocument()
  })

  it("forces a manual setup run but not an action", async () => {
    storedEnvironments([
      { ...stored, actions: [{ id: "test", name: "Test", script: { default: "pnpm test" } }] },
    ])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByDisplayValue("Node")

    fireEvent.click(screen.getByRole("button", { name: "Run setup" }))
    await waitFor(() => expect(executeMock).toHaveBeenCalledTimes(1))
    expect(executeMock).toHaveBeenLastCalledWith(expect.objectContaining({ force: true }))

    fireEvent.click(screen.getByRole("button", { name: "Run Test" }))
    await waitFor(() => expect(executeMock).toHaveBeenCalledTimes(2))
    expect(executeMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ actionId: "test", force: false })
    )
  })
})

describe("bootstrap Agent settings", () => {
  const agent = {
    enabled: true,
    task: "Prepare environment",
    baseUrl: "https://api.example.com/v1",
    model: "bootstrap-model",
    checks: [{ name: "ready", command: "true" }],
  }
  const stored = {
    id: "env-bootstrap",
    projectId: "project-1",
    name: "Bootstrap",
    isEnabled: true,
    setupScript: { default: "" },
    actions: [],
    variables: {},
    keyringReferences: [{ variable: "COGNIA_BOOTSTRAP_API_KEY", keyringRef: "provider:key" }],
    bootstrapAgent: agent,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  }

  it("mounts the bootstrap section and saves edits with keyring references", async () => {
    storedEnvironments([stored])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    expect(await screen.findByLabelText("Initialization task")).toHaveValue("Prepare environment")
    fireEvent.change(screen.getByLabelText("Bootstrap model"), {
      target: { value: "updated-model" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }))
    await waitFor(() => expect(saveMock).toHaveBeenCalled())
    expect(savedEnvironment()).toMatchObject({
      bootstrapAgent: { ...agent, model: "updated-model" },
      keyringReferences: stored.keyringReferences,
    })
  })

  it("preserves optional configuration when disabled and saved", async () => {
    storedEnvironments([stored])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByLabelText("Initialization task")
    fireEvent.click(
      screen.getByRole("switch", { name: "Use a bootstrap Agent for initialization" })
    )
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }))
    await waitFor(() => expect(saveMock).toHaveBeenCalled())
    expect(savedEnvironment()).toMatchObject({
      bootstrapAgent: { ...agent, enabled: false },
    })
  })

  it("saves recipe setup and readiness settings together without executing them", async () => {
    storedEnvironments([
      { ...stored, setupScript: { default: "old setup", byOs: { windows: "old override" } } },
    ])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByLabelText("Initialization recipe")
    await selectOption(screen.getByLabelText("Initialization recipe"), "node-pnpm")
    fireEvent.click(screen.getByRole("button", { name: "Apply recipe" }))
    expect(executeMock).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }))
    await waitFor(() => expect(saveMock).toHaveBeenCalled())
    expect(savedEnvironment().setupScript).toEqual({
      default: "pnpm install --frozen-lockfile",
      byOs: {},
    })
    expect(savedEnvironment()).toMatchObject({
      setupScript: { default: "pnpm install --frozen-lockfile", byOs: {} },
      bootstrapAgent: {
        checks: [{ name: "dependencies", command: "test -d node_modules" }],
        reuse: { inputs: ["package.json", "pnpm-lock.yaml"], outputs: ["node_modules"] },
        commandTimeoutSecs: 300,
        totalTimeoutSecs: 900,
      },
    })
  })

  it("persists provider changes without retaining earlier authentication headers", async () => {
    storedEnvironments([
      {
        ...stored,
        bootstrapAgent: {
          ...agent,
          runtime: "bash",
          binary: "/custom/bootstrap.sh",
          modelOptions: {
            auth: "header",
            apiKeyHeader: "X-Old-Key",
            headersEnv: { "X-Old-Token": "OLD_TOKEN" },
            extraBody: { oldProvider: true },
          },
        },
      },
    ])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByLabelText("Provider preset")
    await selectOption(screen.getByLabelText("Provider preset"), "ollama")
    fireEvent.click(screen.getByRole("button", { name: "Apply provider" }))
    fireEvent.change(screen.getByLabelText("Bootstrap model"), {
      target: { value: "installed-model" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }))
    await waitFor(() => expect(saveMock).toHaveBeenCalled())
    expect(savedEnvironment().bootstrapAgent).toMatchObject({
      runtime: "bash",
      binary: "/custom/bootstrap.sh",
      baseUrl: "http://localhost:11434/v1",
      model: "installed-model",
    })
    expect(savedEnvironment().bootstrapAgent?.modelOptions).toEqual({ auth: "none" })
    expect(executeMock).not.toHaveBeenCalled()
  })

  it("shows translated validation and refuses saving an empty readiness check", async () => {
    storedEnvironments([stored])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByLabelText("Initialization task")
    fireEvent.change(screen.getByLabelText("Readiness check command"), { target: { value: "" } })
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }))
    expect(await screen.findByText(/Add 1–32 checks with unique names/)).toBeInTheDocument()
    expect(saveMock).not.toHaveBeenCalled()
  })

  it("blocks saving an invalid advanced draft instead of publishing stale options", async () => {
    storedEnvironments([stored])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByLabelText("Initialization task")
    fireEvent.change(screen.getByLabelText("Advanced configuration JSON"), {
      target: { value: '{"tools":' },
    })
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }))
    await waitFor(() =>
      expect(
        screen.getAllByText(/Correct the advanced JSON and model options/).length
      ).toBeGreaterThan(0)
    )
    expect(saveMock).not.toHaveBeenCalled()
  })

  it("retains invalid JSON after manual initialization validation and preserves it when disabled", async () => {
    storedEnvironments([stored])
    executeMock.mockResolvedValue({
      success: false,
      bypassed: false,
      bootstrapValidationCode: "options",
    })
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByLabelText("Initialization task")
    const editor = screen.getByLabelText("Advanced configuration JSON")
    fireEvent.change(editor, { target: { value: '{"tools":' } })
    fireEvent.click(screen.getByRole("button", { name: "Run setup" }))
    await waitFor(() => expect(executeMock).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByRole("button", { name: "Run setup" })).toBeEnabled())
    expect(editor).toHaveValue('{"tools":')
    fireEvent.click(
      screen.getByRole("switch", { name: "Use a bootstrap Agent for initialization" })
    )
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }))
    await waitFor(() => expect(saveMock).toHaveBeenCalled())
    expect(savedEnvironment()).toMatchObject({
      bootstrapAgent: { enabled: false, advancedOptionsDraft: '{"tools":' },
    })
  })

  it("uses current credential references and plain variables for a manual initialization", async () => {
    storedEnvironments([stored])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByLabelText("Initialization task")
    fireEvent.change(screen.getByLabelText("Host secret name"), {
      target: { value: "provider:updated" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Add variable" }))
    fireEvent.change(screen.getAllByLabelText("Variable name")[0], { target: { value: "LANG" } })
    fireEvent.change(screen.getByLabelText("Plain value"), { target: { value: "C" } })
    fireEvent.click(screen.getByRole("button", { name: "Run setup" }))
    await waitFor(() => expect(executeMock).toHaveBeenCalled())
    expect(executeMock.mock.calls.at(-1)[0].environment).toMatchObject({
      variables: { LANG: "C" },
      keyringReferences: [{ variable: "COGNIA_BOOTSTRAP_API_KEY", keyringRef: "provider:updated" }],
    })
    expect(saveMock).not.toHaveBeenCalled()
  })

  it("saves a customized local provider without requiring an API key", async () => {
    storedEnvironments([{ ...stored, keyringReferences: [] }])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByLabelText("Initialization task")
    fireEvent.change(screen.getByLabelText("Model API endpoint"), {
      target: { value: "http://localhost:11434/v1" },
    })
    await selectOption(screen.getByLabelText("Authentication"), "none")
    fireEvent.change(screen.getByLabelText("Maximum response tokens"), {
      target: { value: "2048" },
    })
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }))
    await waitFor(() => expect(saveMock).toHaveBeenCalled())
    expect(savedEnvironment()).toMatchObject({
      keyringReferences: [],
      bootstrapAgent: { modelOptions: { auth: "none", maxTokens: 2048 } },
    })
  })
})

it("shows translated bootstrap budget validation before saving", async () => {
  storedEnvironments([
    {
      id: "env-bootstrap",
      projectId: "project-1",
      name: "Bootstrap",
      isEnabled: true,
      setupScript: { default: "" },
      actions: [],
      variables: {},
      keyringReferences: [{ variable: "COGNIA_BOOTSTRAP_API_KEY", keyringRef: "provider:key" }],
      bootstrapAgent: {
        enabled: true,
        task: "Prepare",
        baseUrl: "https://api.example.com/v1",
        model: "model",
        checks: [{ name: "ready", command: "true" }],
      },
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    },
  ])
  render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
  await screen.findByLabelText("Initialization task")
  fireEvent.change(screen.getByLabelText("Maximum steps"), { target: { value: "0" } })
  fireEvent.click(screen.getByRole("button", { name: "Save environment" }))
  expect(await screen.findByText(/Use whole numbers: 1–256 steps/)).toBeInTheDocument()
  expect(saveMock).not.toHaveBeenCalled()
})

describe("the environment list and the editor's guard rails", () => {
  const stored = (overrides: Partial<ProjectEnvironment> = {}): ProjectEnvironment => ({
    id: "env-1",
    projectId: "project-1",
    name: "Node",
    isEnabled: true,
    setupScript: { default: "pnpm install" },
    actions: [],
    variables: {},
    keyringReferences: [],
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  })
  const render2 = () =>
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)

  it("lists every environment with its default and disabled state", async () => {
    storedEnvironments(
      [stored(), stored({ id: "env-2", name: "Python", isEnabled: false })],
      "env-1"
    )
    render2()
    const first = await screen.findByTestId("project-environment-row-env-1")
    expect(first).toHaveTextContent("Node")
    expect(first).toHaveTextContent("Default")
    expect(first).toHaveAttribute("aria-current", "true")
    expect(screen.getByTestId("project-environment-row-env-2")).toHaveTextContent("Disabled")
  })

  /**
   * Picking another environment used to replace the working copy without a
   * word, so an afternoon's setup script was one stray click from gone.
   */
  it("asks before another environment replaces unsaved edits", async () => {
    storedEnvironments([stored(), stored({ id: "env-2", name: "Python" })])
    render2()
    await screen.findByDisplayValue("Node")
    fireEvent.change(screen.getByLabelText("Environment name"), { target: { value: "Edited" } })
    expect(screen.getByTestId("project-environment-unsaved")).toHaveTextContent(
      "changes: Environment name"
    )

    fireEvent.click(screen.getByTestId("project-environment-row-env-2"))
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Discard unsaved changes?")
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(screen.getByLabelText("Environment name")).toHaveValue("Edited")

    fireEvent.click(screen.getByTestId("project-environment-row-env-2"))
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }))
    await waitFor(() => expect(screen.getByLabelText("Environment name")).toHaveValue("Python"))
  })

  it("switches without asking when nothing is unsaved", async () => {
    storedEnvironments([stored(), stored({ id: "env-2", name: "Python" })])
    render2()
    await screen.findByDisplayValue("Node")
    fireEvent.click(screen.getByTestId("project-environment-row-env-2"))
    expect(await screen.findByDisplayValue("Python")).toBeInTheDocument()
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
  })

  it("reverts the working copy to what is stored", async () => {
    storedEnvironments([stored()])
    render2()
    await screen.findByDisplayValue("Node")
    fireEvent.change(screen.getByLabelText("Environment name"), { target: { value: "Edited" } })
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }))
    expect(screen.getByLabelText("Environment name")).toHaveValue("Node")
    expect(screen.queryByTestId("project-environment-unsaved")).not.toBeInTheDocument()
  })

  it("lists a definition that was never saved, and marks it", async () => {
    render2()
    fireEvent.click(screen.getByRole("button", { name: /New environment/ }))
    const rows = await screen.findByTestId("project-environment-list")
    expect(rows).toHaveTextContent("Untitled environment")
    expect(rows).toHaveTextContent("Unsaved")
    expect(screen.getByTestId("project-environment-unsaved")).toHaveTextContent(
      "Give the environment a name to save it."
    )
  })

  /** A reload behind the editor (here, the project default moving) keeps edits. */
  it("keeps unsaved edits through a background reload", async () => {
    storedEnvironments([stored(), stored({ id: "env-2", name: "Python" })])
    const { rerender } = render2()
    await screen.findByDisplayValue("Node")
    fireEvent.change(screen.getByLabelText("Environment name"), { target: { value: "Edited" } })

    storedEnvironments([stored({ name: "Theirs", revision: 2 })], "env-1")
    rerender(
      <ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />
    )
    expect(screen.getByTestId("project-environment-row-env-1")).toHaveTextContent("Theirs")
    expect(screen.getByLabelText("Environment name")).toHaveValue("Edited")
  })

  it("follows what is stored while nothing is unsaved", async () => {
    storedEnvironments([stored()])
    const { rerender } = render2()
    await screen.findByDisplayValue("Node")
    storedEnvironments([stored({ name: "Theirs", revision: 2 })])
    rerender(
      <ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />
    )
    expect(screen.getByLabelText("Environment name")).toHaveValue("Theirs")
  })

  it("opens the asked environment, then the default, then the newest", async () => {
    const environments = ["a", "b", "c"].map((id) => stored({ id, name: id }))
    storedEnvironments(environments, "b")
    const { unmount } = render2()
    expect(await screen.findByDisplayValue("b")).toBeInTheDocument()
    unmount()
    render(
      <ProjectEnvironmentManager
        projectId="project-1"
        executionRoot="/repo"
        scope="local"
        initialEnvironmentId="c"
      />
    ).unmount()
    storedEnvironments(environments)
    render2()
    expect(await screen.findByDisplayValue("a")).toBeInTheDocument()
  })

  it("asks before deleting, and deletes nothing when cancelled", async () => {
    storedEnvironments([stored()])
    render2()
    await screen.findByDisplayValue("Node")
    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }))
    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent("Delete “Node”?")
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument())
    expect(deleteMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }))
    const confirm = await screen.findByRole("alertdialog")
    fireEvent.click(
      Array.from(confirm.querySelectorAll("button")).find(
        (button) => button.textContent === "Delete environment"
      )!
    )
    await waitFor(() =>
      expect(deleteMock).toHaveBeenCalledWith({
        projectId: "project-1",
        environmentId: "env-1",
        baseRevision: 1,
      })
    )
  })

  it("reports a failed delete instead of leaving the panel disabled", async () => {
    storedEnvironments([stored()])
    deleteMock.mockRejectedValueOnce(new Error("disk full"))
    render2()
    await screen.findByDisplayValue("Node")
    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }))
    const confirm = await screen.findByRole("alertdialog")
    fireEvent.click(
      Array.from(confirm.querySelectorAll("button")).find(
        (button) => button.textContent === "Delete environment"
      )!
    )
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not delete the environment: disk full"
    )
    expect(screen.getByRole("button", { name: "Run setup" })).toBeEnabled()
  })

  it("keeps the edits when the Host refuses them", async () => {
    storedEnvironments([stored()])
    saveMock.mockRejectedValueOnce(new Error("not approved"))
    render2()
    await screen.findByDisplayValue("Node")
    fireEvent.change(screen.getByLabelText("Environment name"), { target: { value: "Edited" } })
    fireEvent.click(screen.getByRole("button", { name: "Save environment" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("not approved")
    expect(screen.getByLabelText("Environment name")).toHaveValue("Edited")
    expect(screen.getByRole("button", { name: "Discard changes" })).toBeInTheDocument()
  })

  it("reports a setup run that throws instead of leaving the panel disabled", async () => {
    storedEnvironments([stored()])
    executeMock.mockRejectedValueOnce(new Error("spawn failed"))
    render2()
    await screen.findByDisplayValue("Node")
    fireEvent.click(screen.getByRole("button", { name: "Run setup" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("spawn failed")
    expect(screen.getByRole("button", { name: "Run setup" })).toBeEnabled()
  })

  it("states a failed load and reads again on retry", async () => {
    storedEnvironments([])
    mockStored = { ...mockStored, status: "error", error: "blocked" }
    const { rerender } = render2()
    expect(screen.getByTestId("project-environment-list-error")).toHaveTextContent(
      "Could not load environments: blocked"
    )
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(retryMock).toHaveBeenCalledTimes(1)

    storedEnvironments([stored()])
    rerender(
      <ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />
    )
    expect(await screen.findByDisplayValue("Node")).toBeInTheDocument()
  })

  it("shows when setup last ran, and why it failed", async () => {
    storedEnvironments([stored()])
    mockRuns = [lastRun({ error: "exit 1: pnpm not found" })]
    render2()
    const shown = await screen.findByTestId("project-environment-readiness")
    expect(shown).toHaveTextContent("Last setup: failed")
    expect(shown).toHaveTextContent("exit 1: pnpm not found")
    expect(screen.getByRole("button", { name: "Retry setup" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Bypass once" })).toBeInTheDocument()
  })

  it("says what setup skipped, such as mise install", async () => {
    storedEnvironments([stored()])
    mockRuns = [lastRun({ status: "succeeded", notices: ["miseMissing", "notAKnownNotice"] })]
    render2()
    const shown = await screen.findByTestId("project-environment-readiness")
    expect(shown).toHaveTextContent("mise is not on PATH where setup runs")
    expect(screen.getByTestId("project-environment-notice-miseMissing")).toBeInTheDocument()
    // A key this build has no words for is left out rather than shown raw.
    expect(screen.queryByTestId("project-environment-notice-notAKnownNotice")).toBeNull()
  })
})

describe("an approved repository configuration", () => {
  afterEach(() => {
    mockResolve.mockImplementation(mockResolveUnchanged)
  })

  const config = {
    version: 1,
    roots: [],
    defaults: { execution: "local", base: { kind: "head" } },
    setup: { default: "make setup", byOs: {} },
    actions: [],
    variables: { SHARED: "repo", ONLY_REPO: "x" },
    sparsePaths: [],
    cacheLinks: [],
    include: [],
    requiredSecrets: ["NPM_TOKEN", "GH_TOKEN"],
    capabilities: {},
  }

  /**
   * `mergeWorkspaceConfig` replaces the local setup script and actions with
   * the repository's. The editor kept offering both as if they would run.
   */
  it("says the repository's setup and actions replace this device's", async () => {
    mockVerdict = { kind: "approved", digest: "d", config }
    storedEnvironments([
      {
        id: "env-1",
        projectId: "project-1",
        name: "Node",
        isEnabled: true,
        setupScript: { default: "" },
        actions: [],
        variables: { SHARED: "mine" },
        keyringReferences: [{ variable: "NPM_TOKEN", keyringRef: "npm:token" }],
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByDisplayValue("Node")
    expect(screen.getByTestId("project-environment-repo-replaces-setup")).toBeInTheDocument()
    expect(screen.getByTestId("project-environment-repo-replaces-actions")).toBeInTheDocument()
    expect(screen.getByTestId("project-environment-overridden-variables")).toHaveTextContent(
      "Your local values win for: SHARED"
    )
    expect(screen.getByTestId("project-environment-missing-secrets")).toHaveTextContent(
      "Not bound yet: GH_TOKEN"
    )
  })

  it("runs the draft with the repository's part on top, and says whose setup it was", async () => {
    mockVerdict = { kind: "approved", digest: "d", config }
    mockResolve.mockImplementation(async (input) => ({
      environment: { ...input.environment, setupScript: { default: "make setup" } },
      verdict: { kind: "approved" },
    }))
    storedEnvironments([
      {
        id: "env-1",
        projectId: "project-1",
        name: "Node",
        isEnabled: true,
        setupScript: { default: "local setup" },
        actions: [{ id: "test", name: "Test", script: { default: "local test" } }],
        variables: {},
        keyringReferences: [],
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByDisplayValue("Node")
    fireEvent.change(screen.getByDisplayValue("local setup"), { target: { value: "edited" } })
    // Its actions do not run while the repository's replace them.
    expect(screen.getByRole("button", { name: "Run Test" })).toBeDisabled()

    fireEvent.click(screen.getByRole("button", { name: "Run setup" }))
    expect(
      await screen.findByText("The repository's approved setup completed.")
    ).toBeInTheDocument()
    expect(mockResolve.mock.calls[0][0]).toMatchObject({
      environment: { setupScript: { default: "edited" } },
      executionRoot: "/repo",
      projectId: "project-1",
    })
    expect(executeMock.mock.calls[0][0].environment.setupScript).toEqual({ default: "make setup" })
  })

  it("says nothing of the sort while the configuration is not applied", async () => {
    mockVerdict = { kind: "unapproved", digest: "d", config }
    storedEnvironments([
      {
        id: "env-1",
        projectId: "project-1",
        name: "Node",
        isEnabled: true,
        setupScript: { default: "" },
        actions: [],
        variables: { SHARED: "mine" },
        keyringReferences: [],
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByDisplayValue("Node")
    expect(screen.queryByTestId("project-environment-repo-replaces-setup")).not.toBeInTheDocument()
    expect(screen.queryByTestId("project-environment-missing-secrets")).not.toBeInTheDocument()
  })
})

describe("command diagnostics, cancellation and Host-scoped status (F5, F9)", () => {
  const stored = (overrides: Partial<ProjectEnvironment> = {}): ProjectEnvironment => ({
    id: "env-1",
    projectId: "project-1",
    name: "Node",
    isEnabled: true,
    setupScript: { default: "pnpm install" },
    actions: [],
    variables: {},
    keyringReferences: [],
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  })

  it("renders redacted stdout/stderr, truncation and timeout badges, and lets the user dismiss them", async () => {
    storedEnvironments([stored()])
    executeMock.mockResolvedValueOnce({
      success: false,
      bypassed: false,
      exitCode: 124,
      stdout: "installing [REDACTED]",
      stderr: "network timeout",
      stdoutTruncated: true,
      timedOut: true,
      error: "Project environment setup timed out",
    })
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByDisplayValue("Node")

    fireEvent.click(screen.getByRole("button", { name: "Run setup" }))
    const output = await screen.findByTestId("project-environment-run-output")
    expect(screen.getByTestId("project-environment-stdout")).toHaveTextContent(
      "installing [REDACTED]"
    )
    expect(screen.getByTestId("project-environment-stderr")).toHaveTextContent("network timeout")
    expect(output).toHaveTextContent("Exit code 124")
    expect(output).toHaveTextContent("Timed out")
    expect(output).toHaveTextContent("Output truncated by host limit")

    fireEvent.click(screen.getByRole("button", { name: "Dismiss output" }))
    expect(screen.queryByTestId("project-environment-run-output")).not.toBeInTheDocument()
  })

  it("says that a stop is not confirmed, and keeps the real outcome", async () => {
    storedEnvironments([stored()])
    let unconfirmed!: () => void
    let finish!: (value: unknown) => void
    executeMock.mockImplementationOnce((input: { onStopUnconfirmed: () => void }) => {
      unconfirmed = input.onStopUnconfirmed
      return new Promise((resolve) => {
        finish = resolve
      })
    })
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByDisplayValue("Node")
    fireEvent.click(screen.getByRole("button", { name: "Run setup" }))
    fireEvent.click(await screen.findByTestId("project-environment-cancel-run"))
    act(() => unconfirmed())
    expect(screen.getByRole("alert")).toHaveTextContent("The Host has not confirmed the stop.")

    await act(async () => finish({ success: false, bypassed: false, error: "exited with code 2" }))
    expect(screen.getByRole("alert")).toHaveTextContent("exited with code 2")
  })

  it("offers Cancel run while setup is executing and aborts the executor signal", async () => {
    storedEnvironments([stored()])
    let capturedSignal: AbortSignal | undefined
    let finish!: (value: unknown) => void
    executeMock.mockImplementationOnce((input: { signal?: AbortSignal }) => {
      capturedSignal = input.signal
      return new Promise((resolve) => {
        finish = resolve
      })
    })
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByDisplayValue("Node")

    fireEvent.click(screen.getByRole("button", { name: "Run setup" }))
    const cancelButton = await screen.findByTestId("project-environment-cancel-run")
    expect(capturedSignal?.aborted).toBe(false)

    fireEvent.click(cancelButton)
    expect(capturedSignal?.aborted).toBe(true)

    await act(async () => {
      finish({
        success: false,
        bypassed: false,
        cancelled: true,
        stderr: "terminated",
        error: "Project environment setup was cancelled",
      })
    })
    expect(await screen.findByRole("alert")).toHaveTextContent("Environment command cancelled.")
    expect(screen.queryByTestId("project-environment-cancel-run")).not.toBeInTheDocument()
  })

  it("scopes last-run status to the active Host and clears transient output on Host switch", async () => {
    const remoteA: Transport = { call: jest.fn(), subscribe: jest.fn(() => () => undefined) }
    const remoteB: Transport = { call: jest.fn(), subscribe: jest.fn(() => () => undefined) }
    setActiveRemoteEndpoint({
      remoteHost: { id: "host-a", label: "Host A" },
      baseUrl: "https://a.example",
      deviceId: "d-a",
      devicePrivateKeyJwk: { kty: "EC" },
      deviceKeyThumbprint: "t-a",
      serverVersion: "4",
    })
    setActiveRemoteTransport(remoteA)
    storedEnvironments([stored()])
    mockRuns = [lastRun({ hostKey: "remote:host-a", error: "host-a failure" })]
    executeMock.mockResolvedValueOnce({ success: true, bypassed: false, stdout: "host-a log" })

    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    expect(await screen.findByTestId("project-environment-readiness")).toHaveTextContent(
      "host-a failure"
    )

    fireEvent.click(screen.getByRole("button", { name: "Retry setup" }))
    expect(await screen.findByTestId("project-environment-stdout")).toHaveTextContent("host-a log")

    act(() => {
      setActiveRemoteTransport(remoteB)
      setActiveRemoteEndpoint({
        remoteHost: { id: "host-b", label: "Host B" },
        baseUrl: "https://b.example",
        deviceId: "d-b",
        devicePrivateKeyJwk: { kty: "EC" },
        deviceKeyThumbprint: "t-b",
        serverVersion: "4",
      })
    })

    expect(screen.queryByTestId("project-environment-run-output")).not.toBeInTheDocument()
    expect(screen.getByTestId("project-environment-readiness")).toHaveTextContent(
      "Setup has not run in this workspace yet."
    )
  })

  it("shows Host secret preflight status, warns on secret-like plain variables, and creates Host secrets without saving values in Dexie (F3)", async () => {
    preflightProjectSecretsMock.mockResolvedValue([
      { keyringRef: "npm_token", status: "unauthorized" },
    ])
    listProjectSecretsMock.mockResolvedValue([])
    setProjectSecretMock.mockClear()
    try {
      storedEnvironments([
        stored({
          variables: { OPENAI_API_KEY: "sk-plain-accident" },
          keyringReferences: [{ variable: "NPM_TOKEN", keyringRef: "npm_token" }],
        }),
      ])
      render(
        <ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />
      )

      expect(await screen.findByTestId("plain-secret-warning-0")).toBeInTheDocument()
      expect(await screen.findByTestId("secret-preflight-status-0")).toHaveTextContent(
        "Not authorized for workspace"
      )

      fireEvent.click(screen.getByTestId("project-secret-create-toggle"))
      const form = await screen.findByTestId("project-secret-create-form")
      const inputs = form.querySelectorAll("input")
      fireEvent.change(inputs[0]!, { target: { value: "API_TOKEN" } })
      fireEvent.change(inputs[2]!, { target: { value: "sk-host-only-value" } })
      fireEvent.click(screen.getByTestId("project-secret-create-submit"))

      await waitFor(() =>
        expect(setProjectSecretMock).toHaveBeenCalledWith(
          {
            name: "api_token",
            value: "sk-host-only-value",
            cwd: "/repo",
            adminLease: undefined,
          },
          expect.objectContaining({ remote: false })
        )
      )
      expect(requestProjectSecretsLeaseMock).not.toHaveBeenCalled()
    } finally {
      preflightProjectSecretsMock.mockResolvedValue([])
    }
  })

  it("names a new secret after its variable until the person names it", async () => {
    const user = userEvent.setup()
    storedEnvironments([stored()])
    show()
    await screen.findByDisplayValue("Node")
    fireEvent.click(screen.getByTestId("project-secret-create-toggle"))
    const form = within(await screen.findByTestId("project-secret-create-form"))
    const variable = form.getByLabelText("Variable name")
    const name = form.getByLabelText("Host secret name")
    await user.type(variable, "API_TOKEN")
    expect(name).toHaveValue("api_token")
    await user.clear(variable)
    expect(name).toHaveValue("")
    await user.click(variable)
    await user.paste("DATABASE_URL")
    expect(name).toHaveValue("database_url")
    await user.clear(name)
    await user.type(name, "prod/db")
    await user.type(variable, "_MAIN")
    expect(name).toHaveValue("prod/db")
  })

  it("acquires an interactive adminLease on remote Hosts, handles consent codes, and clears consent on Host switch (F3, F4, F13)", async () => {
    const remoteTransportA: Transport = {
      call: jest.fn(),
      subscribe: jest.fn(() => () => undefined),
    }
    const remoteTransportB: Transport = {
      call: jest.fn(),
      subscribe: jest.fn(() => () => undefined),
    }
    setActiveRemoteTransport(remoteTransportA)
    setActiveRemoteEndpoint({
      remoteHost: { id: "host-a", label: "Host A" },
      baseUrl: "https://a.example",
      deviceId: "d-a",
      devicePrivateKeyJwk: { kty: "EC" },
      deviceKeyThumbprint: "t-a",
      serverVersion: "4",
    })
    requestProjectSecretsLeaseMock
      .mockReset()
      .mockRejectedValueOnce(
        new HostConsentRequiredError("REMOTE_CONSENT_REQUIRED (code P4R9)", "P4R9")
      )
      .mockResolvedValueOnce({
        token: "lease-host-a",
        operations: [
          "project_environment_secret_set",
          "project_environment_secret_grant",
          "project_environment_secret_delete",
        ],
        expiresAt: Date.now() + 600_000,
      })
    setProjectSecretMock.mockClear()
    storedEnvironments([stored()])

    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByTestId("project-secret-create-toggle")

    fireEvent.click(screen.getByTestId("project-secret-create-toggle"))
    const form = await screen.findByTestId("project-secret-create-form")
    const inputs = form.querySelectorAll("input")
    fireEvent.change(inputs[0]!, { target: { value: "REMOTE_TOKEN" } })
    fireEvent.change(inputs[2]!, { target: { value: "sk-remote-secret" } })
    fireEvent.click(screen.getByTestId("project-secret-create-submit"))

    const consent = await screen.findByTestId("project-secret-consent")
    expect(consent).toHaveTextContent("P4R9")
    expect(setProjectSecretMock).not.toHaveBeenCalled()

    // Continuing after approval retries on the pinned remote route with the granted lease.
    fireEvent.click(within(consent).getByRole("button", { name: "I approved it, continue" }))
    await waitFor(() =>
      expect(setProjectSecretMock).toHaveBeenCalledWith(
        {
          name: "remote_token",
          value: "sk-remote-secret",
          cwd: "/repo",
          adminLease: "lease-host-a",
        },
        expect.objectContaining({ remote: true, transport: remoteTransportA })
      )
    )

    // A pending consent prompt on Host A clears immediately if the user switches to Host B.
    requestProjectSecretsLeaseMock.mockRejectedValueOnce(
      new HostConsentRequiredError("REMOTE_CONSENT_REQUIRED (code Z9X1)", "Z9X1")
    )
    act(() => {
      setActiveRemoteTransport(remoteTransportB)
      setActiveRemoteEndpoint({
        remoteHost: { id: "host-b", label: "Host B" },
        baseUrl: "https://b.example",
        deviceId: "d-b",
        devicePrivateKeyJwk: { kty: "EC" },
        deviceKeyThumbprint: "t-b",
        serverVersion: "4",
      })
    })
    expect(screen.queryByTestId("project-secret-consent")).not.toBeInTheDocument()
  })

  it("leaves the next Host's secrets editable while a write to the previous one still runs", async () => {
    let finishWrite!: () => void
    setProjectSecretMock.mockReset().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = () =>
            resolve({ name: "api_token", revision: "r1", authorizedWorkspaces: [] })
        })
    )
    storedEnvironments([stored()])
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    const fill = async () => {
      fireEvent.click(await screen.findByTestId("project-secret-create-toggle"))
      const form = await screen.findByTestId("project-secret-create-form")
      const inputs = form.querySelectorAll("input")
      fireEvent.change(inputs[0]!, { target: { value: "API_TOKEN" } })
      fireEvent.change(inputs[2]!, { target: { value: "sk-value" } })
    }
    await fill()
    fireEvent.click(screen.getByTestId("project-secret-create-submit"))
    await waitFor(() => expect(setProjectSecretMock).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId("project-secret-create-submit")).toBeDisabled()

    act(() => setActiveRemoteTransport({ call: jest.fn(), subscribe: jest.fn(() => () => {}) }))
    await fill()
    expect(screen.getByTestId("project-secret-create-submit")).toBeEnabled()

    // The late answer belongs to the first Host and changes nothing here.
    await act(async () => finishWrite())
    expect(screen.getByTestId("project-secret-create-submit")).toBeEnabled()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("deletes a listed Host secret via deleteProjectSecret and removes it from the chip list (F3)", async () => {
    deleteProjectSecretMock.mockClear().mockResolvedValue(true)
    storedEnvironments([stored()])
    listProjectSecretsMock
      .mockResolvedValueOnce([
        { name: "npm_token", revision: "rev-1", authorizedWorkspaces: ["/repo"] },
      ])
      .mockResolvedValueOnce([])
    preflightProjectSecretsMock.mockResolvedValue([])

    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    const deleteBtn = await screen.findByTestId("project-secret-delete-npm_token")
    fireEvent.click(deleteBtn)

    await waitFor(() =>
      expect(deleteProjectSecretMock).toHaveBeenCalledWith(
        "npm_token",
        expect.objectContaining({ remote: false }),
        undefined
      )
    )
    await waitFor(() =>
      expect(screen.queryByTestId("project-secret-delete-npm_token")).not.toBeInTheDocument()
    )
  })
})

describe("a write that needs the person's decision", () => {
  const stored = (overrides: Partial<ProjectEnvironment> = {}): ProjectEnvironment => ({
    id: "env-1",
    projectId: "project-1",
    name: "Node",
    isEnabled: true,
    setupScript: { default: "pnpm install" },
    actions: [],
    variables: { MODE: "dev" },
    keyringReferences: [],
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  })
  const open = async () => {
    render(<ProjectEnvironmentManager projectId="project-1" executionRoot="/repo" scope="local" />)
    await screen.findByDisplayValue("Node")
  }
  const rename = (name: string) =>
    fireEvent.change(screen.getByLabelText("Environment name"), { target: { value: name } })
  const save = () => fireEvent.click(screen.getByRole("button", { name: "Save environment" }))
  const confirmDelete = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Delete environment" }))
    const dialog = await screen.findByRole("alertdialog")
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete environment" }))
  }

  it("keeps the edits, shows what else changed, and saves on top of it when told to", async () => {
    storedEnvironments([stored()])
    const theirs = stored({ name: "Theirs", variables: { MODE: "prod" }, revision: 4 })
    saveMock.mockResolvedValueOnce({ ok: false, reason: "stale", current: theirs })
    await open()
    rename("Mine")
    save()

    const conflict = await screen.findByTestId("project-environment-conflict")
    expect(conflict).toHaveTextContent("Theirs")
    expect(conflict).toHaveTextContent("MODE=prod")
    expect(conflict).not.toHaveTextContent("pnpm install")
    expect(screen.getByLabelText("Environment name")).toHaveValue("Mine")
    expect(saveMock).toHaveBeenCalledTimes(1)

    fireEvent.click(
      within(conflict).getByRole("button", { name: /Use the saved value of .*variables/i })
    )
    expect(screen.getByLabelText("Plain value")).toHaveValue("prod")
    save()
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2))
    expect(saveMock.mock.calls[1][0]).toMatchObject({
      environment: { name: "Mine", variables: { MODE: "prod" } },
      baseRevision: 4,
    })
    await waitFor(() =>
      expect(screen.queryByTestId("project-environment-conflict")).not.toBeInTheDocument()
    )
  })

  it("can create an environment again that was deleted meanwhile", async () => {
    storedEnvironments([stored()])
    saveMock.mockResolvedValueOnce({ ok: false, reason: "stale", current: null })
    await open()
    rename("Mine")
    save()
    expect(await screen.findByTestId("project-environment-conflict")).toHaveTextContent(
      "Somebody deleted this environment meanwhile"
    )
    save()
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2))
    expect(saveMock.mock.calls[1][0]).toMatchObject({
      environment: { id: "env-1", name: "Mine" },
      baseRevision: null,
    })
  })

  it("deletes a newer version only after it was shown", async () => {
    storedEnvironments([stored()])
    deleteMock.mockResolvedValueOnce({
      ok: false,
      reason: "stale",
      current: stored({ name: "Theirs", revision: 4 }),
    })
    await open()
    await confirmDelete()
    expect(await screen.findByTestId("project-environment-conflict")).toHaveTextContent("Theirs")
    await confirmDelete()
    await waitFor(() => expect(deleteMock).toHaveBeenCalledTimes(2))
    expect(deleteMock.mock.calls[1][0].baseRevision).toBe(4)
  })

  it("asks when what is switched off turns out to have become the default", async () => {
    storedEnvironments([
      stored(),
      stored({ id: "env-2", name: "Python" }),
      stored({ id: "env-3", isEnabled: false }),
    ])
    saveMock.mockResolvedValueOnce({ ok: false, reason: "default_required" })
    await open()
    fireEvent.click(screen.getByRole("switch", { name: "Enabled" }))
    save()

    const dialog = await screen.findByRole("alertdialog")
    expect(dialog).toHaveTextContent("Which environment is the default now?")
    const user = userEvent.setup()
    await user.click(screen.getByTestId("next-default-environment"))
    // A disabled one cannot follow.
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "No default: work without an environment",
      "Python",
    ])
    await user.click(screen.getByRole("option", { name: "Python" }))
    fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }))
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2))
    expect(saveMock.mock.calls[1][0]).toMatchObject({
      environment: { id: "env-1", isEnabled: false },
      baseRevision: 1,
      defaultEnvironmentId: "env-2",
    })
  })

  it("can leave the workspace without a default after deleting it", async () => {
    storedEnvironments([stored()], "env-1")
    await open()
    await confirmDelete()
    // Asked before anything is sent, so a Host's owner approves one change.
    const question = await screen.findByRole("button", { name: "Continue" })
    expect(deleteMock).not.toHaveBeenCalled()
    fireEvent.click(question)
    await waitFor(() => expect(deleteMock).toHaveBeenCalledTimes(1))
    expect(deleteMock.mock.calls[0][0]).toEqual({
      projectId: "project-1",
      environmentId: "env-1",
      baseRevision: 1,
      defaultEnvironmentId: null,
    })
  })

  it("waits for the Host's owner and then sends the same change again", async () => {
    storedEnvironments([stored()])
    saveMock.mockRejectedValueOnce(new HostConsentRequiredError("REMOTE_CONSENT_REQUIRED", "P4R9"))
    await open()
    rename("Mine")
    save()
    expect(await screen.findByTestId("host-approval-notice")).toHaveTextContent("P4R9")
    // The change stays as it was asked for, whatever is typed meanwhile.
    rename("Later")
    fireEvent.click(screen.getByRole("button", { name: "I approved it, continue" }))
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2))
    expect(saveMock.mock.calls[1][0]).toEqual(saveMock.mock.calls[0][0])
  })

  it("asks the Host's owner about one change of the run target, not one per try", async () => {
    storedEnvironments([stored()])
    saveMock
      .mockRejectedValueOnce(new HostConsentRequiredError("REMOTE_CONSENT_REQUIRED", "P4R9"))
      .mockRejectedValueOnce(new HostConsentRequiredError("REMOTE_CONSENT_REQUIRED", "P4R9"))
    let now = 1_800_000_000_000
    const clock = jest.spyOn(Date, "now").mockImplementation(() => (now += 1_000))
    try {
      await open()
      fireEvent.click(screen.getByRole("radio", { name: "Host process" }))
      save()
      fireEvent.click(await screen.findByRole("button", { name: "I approved it, continue" }))
      await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(2))
      await screen.findByTestId("host-approval-notice")
      // Pressing Save again in place of "continue" asks for the same thing.
      save()
      await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(3))
      const [first, ...later] = saveMock.mock.calls.map(([input]) => input)
      expect(first.environment.runtime).toMatchObject({ target: { kind: "process" } })
      for (const input of later) expect(input).toEqual(first)
    } finally {
      clock.mockRestore()
    }
  })
})
