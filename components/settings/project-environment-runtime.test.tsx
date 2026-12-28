import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import type {
  ProjectRuntimeEnvironmentActions,
  ProjectRuntimeEnvironmentState,
  UseProjectRuntimeEnvironmentInput,
} from "@/hooks/sandbox/use-project-runtime-environment"
import type {
  ProjectEnvironment,
  ProjectRuntimeSelection,
} from "@cognia/plugin-contract/types/project-environment"
import type { EnvironmentCatalogView } from "@/types/sandbox/environment-catalog"
import type {
  EnvironmentWriteResult,
  SaveProjectEnvironmentInput,
} from "@/lib/db/project-environments"
import { HostConsentRequiredError } from "@/lib/tauri/admin-lease"
import en from "@/i18n/messages/en/projectEnvironment.json"
import zh from "@/i18n/messages/zh-CN/projectEnvironment.json"

// The hook has its own suite. Here it is a controllable double that records
// what the panel handed it and lets a test drive `save` through `onSave`.
let lastInput: UseProjectRuntimeEnvironmentInput | undefined
let hookState: ProjectRuntimeEnvironmentState
const setDraft = jest.fn((next: ProjectRuntimeSelection | undefined) => {
  hookState = { ...hookState, draft: next }
})
const approve = jest.fn()
const revoke = jest.fn()

jest.mock("./sandbox-management-panels", () => ({
  SandboxManagementPanels: ({ projectId }: { projectId: string }) => (
    <div data-testid="sandbox-management" data-project-id={projectId} />
  ),
}))

jest.mock("@/hooks/sandbox/use-project-runtime-environment", () => {
  const actual = jest.requireActual("@/hooks/sandbox/use-project-runtime-environment")
  return {
    ...actual,
    useProjectRuntimeEnvironment: (
      input: UseProjectRuntimeEnvironmentInput
    ): ProjectRuntimeEnvironmentState & ProjectRuntimeEnvironmentActions => {
      lastInput = input
      return {
        ...hookState,
        setDraft,
        save: async () => {
          await input.onSave(hookState.draft)
        },
        approve,
        revoke,
        grantEgress: jest.fn(),
        reload: jest.fn(),
        buildEnvironment: jest.fn(),
        cancelBuild: jest.fn(),
        openPort: jest.fn(),
        closePort: jest.fn(),
      }
    },
  }
})

const saveMock = jest.fn<Promise<EnvironmentWriteResult>, [SaveProjectEnvironmentInput]>()
jest.mock("@/lib/workspace/environment-writes", () => ({
  saveEnvironment: (input: SaveProjectEnvironmentInput) => saveMock(input),
}))
const readRepoMock = jest.fn<Promise<{ remote: string; commitSha: string } | undefined>, [string]>(
  async () => ({
    remote: "git@github.com:acme/app.git",
    commitSha: "c".repeat(40),
  })
)
jest.mock("@/lib/sandbox/run-environment", () => ({
  ...jest.requireActual("@/lib/sandbox/run-environment"),
  readRepositoryCoordinates: (root: string) => readRepoMock(root),
}))
jest.mock("@/stores/project/project-store", () => ({
  useProjectStore: (selector: (state: unknown) => unknown) =>
    selector({ projects: [{ id: "prj1", roots: [{ id: "r1", path: "/repo", isPrimary: true }] }] }),
}))

import { compactSelection, ProjectEnvironmentRuntime } from "./project-environment-runtime"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"

const DIGEST = `sha256:${"a".repeat(64)}`

function catalog(): EnvironmentCatalogView {
  return {
    poolEnabled: true,
    multiTenant: false,
    floor: "container",
    defaultEntryId: "default",
    entries: [
      {
        id: "default",
        scope: "baseline",
        label: "Runner",
        image: { registry: "ghcr.io", repository: "cognia/runner", digest: DIGEST },
        effectiveFloor: "container",
        sizeClassIds: ["small", "gpu"],
        source: "legacy",
      },
    ],
    rejected: [],
    sizeClasses: [
      {
        id: "small",
        label: "Small",
        cpuMillis: 2000,
        memoryMib: 4096,
        ephemeralStorageMib: 1,
        volumeMib: 1,
      },
      {
        id: "gpu",
        label: "GPU",
        cpuMillis: 8000,
        memoryMib: 32768,
        ephemeralStorageMib: 1,
        volumeMib: 1,
        gpu: { count: 1, resourceName: "nvidia.com/gpu" },
      },
    ],
    egressPresets: [{ id: "npm", label: "npm registry", domains: ["registry.npmjs.org"] }],
    bundle: {
      current: { digest: DIGEST, releaseTag: "v2" },
      retained: [{ digest: `sha256:${"b".repeat(64)}`, releaseTag: "v1" }],
    },
  }
}

function state(over: Partial<ProjectRuntimeEnvironmentState> = {}): ProjectRuntimeEnvironmentState {
  return {
    loading: false,
    poolEnabled: true,
    catalog: catalog(),
    driver: {
      driver: "docker",
      deploymentId: "dep",
      instanceId: "inst",
      multiTenant: false,
      isolationFloor: "container",
      availableTiers: ["container"],
      reachable: true,
      bundles: [],
    },
    saved: undefined,
    draft: { source: { kind: "auto" }, updatedAt: 1 },
    declaration: { kind: "absent" },
    approvals: [],
    busy: false,
    portsAvailable: false,
    ...over,
  }
}

const stored: ProjectEnvironment = {
  id: "env-1",
  projectId: "prj1",
  name: "Node",
  isEnabled: true,
  setupScript: { default: "pnpm install" },
  actions: [],
  variables: { NODE_ENV: "development" },
  keyringReferences: [],
  revision: 3,
  createdAt: 1,
  updatedAt: 1,
}

beforeEach(() => {
  clearActiveRuntimeTargetContext()
  lastInput = undefined
  hookState = state()
  setDraft.mockClear()
  saveMock.mockReset().mockImplementation(async ({ environment }) => ({
    ok: true,
    environment: { ...environment, revision: 4, createdAt: 1, updatedAt: 2 },
    defaultEnvironmentId: null,
  }))
  readRepoMock.mockReset().mockResolvedValue({
    remote: "git@github.com:acme/app.git",
    commitSha: "c".repeat(40),
  })
})

function renderPanel(over: Partial<Parameters<typeof ProjectEnvironmentRuntime>[0]> = {}) {
  return render(
    <ProjectEnvironmentRuntime
      projectId="prj1"
      executionRoot="/repo"
      environment={stored}
      {...over}
    />
  )
}

describe("ProjectEnvironmentRuntime", () => {
  it("wires snapshot and preview panels to this project when the Host pool is enabled", async () => {
    await act(async () => {
      renderPanel()
    })
    expect(screen.getByTestId("sandbox-management")).toHaveAttribute("data-project-id", "prj1")
  })

  it("limits the runtime selection's promise to external agents in both locales", () => {
    renderPanel()
    // The description is the manager's section heading now (asserted in its
    // suite); the panel itself carries the opt-in that makes the promise.
    expect(screen.getByText(en.runtime.optIn)).toBeInTheDocument()
    expect(en.runtime.description).toContain("Built-in agents are not affected")
    expect(en.runtime.optIn).toContain("external agents")
    expect(zh.runtime.description).toContain("内置 Agent 不受影响")
    expect(zh.runtime.optIn).toContain("外部 Agent")
  })

  it("has nothing to attach a selection to before the environment is saved", () => {
    renderPanel({ environment: undefined })
    expect(screen.getByText(en.runtime.noEnvironment)).toBeInTheDocument()
    expect(screen.queryByTestId("runtime-save")).not.toBeInTheDocument()
  })

  it("hands the hook the stored selection, policy and the checkout's coordinates", async () => {
    renderPanel({
      environment: {
        ...stored,
        runtime: { source: { kind: "auto" }, updatedAt: 4 },
        policy: { requiredRuntimeCapabilities: [], requireSandbox: true },
      },
    })
    await waitFor(() =>
      expect(lastInput?.repository).toEqual({
        remote: "git@github.com:acme/app.git",
        commitSha: "c".repeat(40),
      })
    )
    expect(lastInput?.saved).toEqual({ source: { kind: "auto" }, updatedAt: 4 })
    expect(lastInput?.policy?.requireSandbox).toBe(true)
    expect(lastInput?.project?.roots?.[0]?.path).toBe("/repo")
  })

  // Q39. A deployment that never opted in says so plainly, and keeps the
  // project's choice for when it does.
  it("says the pool is off, and that a saved selection is kept", () => {
    hookState = state({
      poolEnabled: false,
      catalog: undefined,
      driver: undefined,
      saved: hookState.draft,
    })
    renderPanel()
    expect(screen.getByTestId("runtime-pool-off")).toHaveTextContent(en.runtime.poolOff)
    expect(screen.getByTestId("runtime-pool-off")).toHaveTextContent(en.runtime.poolOffKept)
  })

  // ADR-0221: on a desktop the pool is off until a remote provider is set up,
  // which is the user's to do, not an operator's.
  it("points a desktop at its remote sandbox settings when the pool is off", () => {
    const marker = "__TAURI_INTERNALS__"
    ;(window as unknown as Record<string, unknown>)[marker] = {}
    try {
      hookState = state({ poolEnabled: false, catalog: undefined, driver: undefined })
      renderPanel()
      expect(screen.getByTestId("runtime-pool-off")).toHaveTextContent(en.runtime.poolOffDesktop)
    } finally {
      delete (window as unknown as Record<string, unknown>)[marker]
    }
  })

  it("names the driver and the tiers it can provide", () => {
    renderPanel()
    expect(screen.getByTestId("runtime-driver")).toHaveTextContent("Sandbox driver: docker")
    expect(screen.getByTestId("runtime-driver")).toHaveTextContent("Container")
  })

  it("says the driver is unreachable rather than listing no tiers", () => {
    hookState = state({
      driver: {
        ...state().driver!,
        reachable: false,
        availableTiers: [],
        unreachableReason: "no socket",
      },
    })
    renderPanel()
    expect(screen.getByTestId("runtime-driver")).toHaveTextContent(
      "The sandbox driver is unreachable: no socket"
    )
  })

  it("turns the selection off and on through the opt-in switch", () => {
    renderPanel()
    const toggle = screen.getByRole("switch", { name: en.runtime.optIn })
    expect(toggle).toBeChecked()

    fireEvent.click(toggle)
    expect(setDraft).toHaveBeenLastCalledWith(undefined)
  })

  it("hides every selection control while the project has not opted in", () => {
    hookState = state({ draft: undefined })
    renderPanel()
    expect(screen.queryByTestId("runtime-selection")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("switch", { name: en.runtime.optIn }))
    expect(setDraft).toHaveBeenLastCalledWith(expect.objectContaining({ source: { kind: "auto" } }))
  })

  // ADR-0221: where the sandbox runs, chosen among the Host's drivers.
  describe("runs on", () => {
    const withProviders = (
      providers: NonNullable<ProjectRuntimeEnvironmentState["driver"]>["providers"]
    ) => state({ driver: { ...state().driver!, providers } })
    const local = {
      id: "local",
      driver: "docker",
      remote: false,
      isDefault: false,
      reachable: true,
      availableTiers: ["container" as const],
    }
    const e2b = {
      id: "e2b",
      driver: "e2b",
      label: "E2B cloud",
      remote: true,
      isDefault: true,
      reachable: true,
      availableTiers: ["vm" as const],
      usage: { instances: 2, sessions: 3 },
    }
    const open = () =>
      fireEvent.keyDown(screen.getByRole("combobox", { name: en.runtime.target.label }), {
        key: "Enter",
      })

    it("offers only automatic and the local driver on a Host with no providers", async () => {
      renderPanel()
      open()
      expect(
        await screen.findByRole("option", { name: en.runtime.target.auto })
      ).toBeInTheDocument()
      expect(screen.getByRole("option", { name: en.runtime.target.local })).toBeInTheDocument()
      expect(screen.getAllByRole("option")).toHaveLength(2)
    })

    it("lists remote providers with their state, and no local driver when the Host has none", async () => {
      hookState = withProviders([
        e2b,
        {
          ...e2b,
          id: "k8s",
          label: undefined,
          reachable: false,
          unavailableCode: "sandbox_provider_unreachable",
        },
      ])
      renderPanel()
      expect(screen.getByTestId("runtime-provider-e2b")).toHaveTextContent(
        "E2B cloud: 2 running, 3 sessions"
      )
      expect(screen.getByTestId("runtime-provider-k8s")).toHaveTextContent(
        "k8s: unreachable (sandbox_provider_unreachable)"
      )
      open()
      expect(await screen.findByRole("option", { name: "E2B cloud" })).toBeInTheDocument()
      expect(screen.getByRole("option", { name: "k8s (unreachable)" })).toBeInTheDocument()
      expect(
        screen.queryByRole("option", { name: en.runtime.target.local })
      ).not.toBeInTheDocument()
    })

    it("stores a chosen provider, and automatic as no target", async () => {
      hookState = withProviders([local, e2b])
      renderPanel()
      open()
      fireEvent.click(await screen.findByRole("option", { name: "E2B cloud" }))
      expect(setDraft).toHaveBeenLastCalledWith(
        expect.objectContaining({ target: { kind: "provider", providerId: "e2b" } })
      )
    })

    it("says what a remote run takes with it", () => {
      hookState = state({
        ...withProviders([local, e2b]),
        draft: {
          source: { kind: "auto" },
          target: { kind: "provider", providerId: "e2b" },
          updatedAt: 1,
        },
      })
      renderPanel()
      expect(screen.getByText(en.runtime.target.hintRemote)).toBeInTheDocument()
    })

    it("keeps a saved provider the Host no longer has visible", () => {
      hookState = state({
        ...withProviders([local]),
        draft: {
          source: { kind: "auto" },
          target: { kind: "provider", providerId: "gone" },
          updatedAt: 1,
        },
      })
      renderPanel()
      expect(screen.getByRole("combobox", { name: en.runtime.target.label })).toHaveTextContent(
        "gone (not on this host)"
      )
    })
  })

  describe("labels what is not real yet (Rule 7)", () => {
    it("shows egress as enforced when the sandbox driver is reachable and warns when unavailable", () => {
      renderPanel()
      expect(screen.getByTestId("runtime-egress-enforced")).toHaveTextContent(
        en.runtime.egressEnforced
      )
      const baseDriver = hookState.driver!
      hookState = state({
        driver: {
          ...baseDriver,
          reachable: false,
          availableTiers: [],
          unreachableReason: "daemon down",
        },
      })
      renderPanel()
      expect(screen.getByText(en.runtime.egressNotEnforced)).toHaveAttribute(
        "data-dormant",
        "egress"
      )
    })

    it("labels credentials as the host's own", () => {
      renderPanel()
      expect(screen.getByText(en.runtime.credentials)).toHaveAttribute(
        "data-dormant",
        "credentials"
      )
    })

    it("labels the local-container toggle as live when local Docker is reachable, and dormant when unreachable", () => {
      renderPanel()
      expect(screen.getByTestId("runtime-local-container-live")).toHaveTextContent(
        en.runtime.localContainerLive
      )

      const baseDriver = hookState.driver!
      hookState = state({
        driver: { ...baseDriver, reachable: false },
      })
      const { container } = renderPanel()
      const toggle = container.querySelector('[data-dormant="local-container"]')
      expect(toggle).toHaveTextContent(en.runtime.localContainerDormant)
    })

    // Listed so the size model does not change when GPU sandboxes land, and
    // not selectable, because admission refuses `gpu_not_supported`.
    it("lists a GPU size as unavailable and does not let it be chosen", async () => {
      renderPanel()
      fireEvent.keyDown(screen.getByRole("combobox", { name: en.runtime.size }), { key: "Enter" })

      const gpu = await screen.findByRole("option", {
        name: "GPU — GPU sandboxes are not available yet",
      })
      expect(gpu).toHaveAttribute("aria-disabled", "true")
      expect(gpu).toHaveAttribute("data-dormant", "gpu")
      expect(screen.getByRole("option", { name: "Small · 2 vCPU · 4096 MiB" })).not.toHaveAttribute(
        "aria-disabled",
        "true"
      )
    })

    // The driver attests what it can provide; offering a tier it cannot is
    // offering a run that will be refused.
    it("marks a tier this host cannot provide", async () => {
      renderPanel()
      fireEvent.keyDown(screen.getByRole("combobox", { name: en.runtime.isolation }), {
        key: "Enter",
      })

      expect(
        await screen.findByRole("option", { name: "gVisor — not available on this host" })
      ).toBeInTheDocument()
      expect(screen.getByRole("option", { name: "Container" })).toBeInTheDocument()
    })

    it("writes the always-on host's opt-out to host processes", () => {
      renderPanel()
      expect(screen.getByText(en.runtime.hostProcessHint)).toBeInTheDocument()
      fireEvent.click(screen.getByRole("switch", { name: en.runtime.hostProcess }))
      expect(setDraft).toHaveBeenLastCalledWith(expect.objectContaining({ hostProcess: true }))
    })

    it("explains and refuses to save an opt-out beside required isolation", () => {
      hookState = state({
        draft: { source: { kind: "auto" }, hostProcess: true, updatedAt: 1 },
      })
      const { unmount } = renderPanel()
      expect(screen.queryByTestId("runtime-isolation-conflict")).not.toBeInTheDocument()
      expect(screen.getByTestId("runtime-save")).toBeEnabled()
      unmount()

      hookState = state({
        draft: {
          source: { kind: "auto" },
          hostProcess: true,
          isolationMinimum: "gvisor",
          updatedAt: 1,
        },
      })
      renderPanel()
      expect(screen.getByTestId("runtime-isolation-conflict")).toHaveTextContent(
        en.runtime.hostProcessConflict
      )
      expect(screen.getByTestId("runtime-save")).toBeDisabled()
    })

    it("writes the local-container request so a run refuses instead of silently ignoring it", () => {
      renderPanel()
      fireEvent.click(screen.getByRole("switch", { name: en.runtime.localContainer }))
      expect(setDraft).toHaveBeenLastCalledWith(expect.objectContaining({ localContainer: true }))
    })
  })

  describe("saving", () => {
    // `environment` is the STORED row: saving the runtime section must not
    // publish unsaved edits made in the editor around it, and must stamp and
    // compact the selection it writes.
    it("writes only the runtime onto the stored row and reports it", async () => {
      const onSaved = jest.fn()
      hookState = state({
        draft: {
          source: { kind: "catalog", catalogEntryId: "default" },
          sizeClassId: undefined,
          lifecycle: "ephemeral",
          updatedAt: 1,
        },
      })
      renderPanel({ onSaved })

      await act(async () => {
        fireEvent.click(screen.getByTestId("runtime-save"))
      })

      expect(saveMock).toHaveBeenCalledTimes(1)
      const { environment: written, baseRevision } = saveMock.mock.calls[0][0]
      expect(baseRevision).toBe(3)
      expect(written).toMatchObject({
        id: "env-1",
        name: "Node",
        variables: { NODE_ENV: "development" },
      })
      expect(written.runtime).toEqual({
        source: { kind: "catalog", catalogEntryId: "default" },
        lifecycle: "ephemeral",
        updatedAt: expect.any(Number),
      })
      expect(Object.keys(written.runtime ?? {})).not.toContain("sizeClassId")
      expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ ...written, revision: 4 }))
      expect(screen.getByText(en.runtime.saved)).toBeInTheDocument()
    })

    // Opting out writes no selection at all, not a selection that says "none".
    it("removes the runtime key when the project opts out", async () => {
      hookState = state({ draft: undefined })
      renderPanel({
        environment: { ...stored, runtime: { source: { kind: "auto" }, updatedAt: 1 } },
      })

      await act(async () => {
        fireEvent.click(screen.getByTestId("runtime-save"))
      })

      expect(saveMock.mock.calls[0][0].environment).not.toHaveProperty("runtime")
    })

    it.each<[string, () => void, string]>([
      [
        "the Host refuses it",
        () => saveMock.mockRejectedValueOnce(new Error("not approved")),
        "not approved",
      ],
      [
        "somebody else saved meanwhile",
        () =>
          saveMock.mockResolvedValueOnce({
            ok: false,
            reason: "stale",
            current: { ...stored, revision: 9 },
          }),
        en.runtime.changedMeanwhile,
      ],
    ])("keeps the choice open when %s", async (_case, arrange, shown) => {
      arrange()
      const onSaved = jest.fn()
      renderPanel({ onSaved })
      await act(async () => {
        fireEvent.click(screen.getByTestId("runtime-save"))
      })
      expect(screen.getByRole("alert")).toHaveTextContent(shown)
      expect(onSaved).not.toHaveBeenCalled()
      expect(screen.queryByText(en.runtime.saved)).not.toBeInTheDocument()
    })

    it("sends the same choice again once the Host's owner approved it", async () => {
      saveMock.mockRejectedValueOnce(
        new HostConsentRequiredError("REMOTE_CONSENT_REQUIRED", "P4R9")
      )
      renderPanel()
      await act(async () => {
        fireEvent.click(screen.getByTestId("runtime-save"))
      })
      const notice = screen.getByTestId("host-approval-notice")
      expect(notice).toHaveTextContent("P4R9")
      await act(async () => {
        fireEvent.click(within(notice).getByRole("button"))
      })
      expect(saveMock).toHaveBeenCalledTimes(2)
      expect(saveMock.mock.calls[1][0]).toEqual(saveMock.mock.calls[0][0])
      expect(screen.getByText(en.runtime.saved)).toBeInTheDocument()
    })
  })

  it("wires the declaration card to the hook's approve and revoke", () => {
    hookState = state({
      approvals: [
        {
          id: "apr1",
          projectId: "prj1",
          normalizedRemote: "github.com/acme/app",
          path: ".devcontainer.json",
          declarationDigest: "d".repeat(64),
          runtimeFieldsDigest: "r".repeat(64),
          approverUserId: "usr",
          via: "hostOwner",
          approvedAt: 1,
        },
      ],
    })
    renderPanel()
    fireEvent.click(
      screen.getByRole("button", { name: "Revoke the approval for .devcontainer.json" })
    )
    expect(revoke).toHaveBeenCalledWith("apr1")
  })

  it("shows a failure the hook reports", () => {
    hookState = state({ error: "approval_authority_insufficient" })
    renderPanel()
    expect(screen.getByRole("alert")).toHaveTextContent("approval_authority_insufficient")
  })

  it("re-reads repository coordinates when the active execution Host switches (F9)", async () => {
    setActiveRuntimeTargetContext("acct-01", "host-a", 1)
    renderPanel()
    await waitFor(() => expect(lastInput?.repository?.commitSha).toBe("c".repeat(40)))

    readRepoMock.mockResolvedValueOnce({
      remote: "git@github.com:acme/app.git",
      commitSha: "d".repeat(40),
    })
    act(() => {
      setActiveRuntimeTargetContext("acct-01", "host-b", 2)
    })
    await waitFor(() => expect(lastInput?.repository?.commitSha).toBe("d".repeat(40)))
    expect(readRepoMock).toHaveBeenCalledTimes(2)
  })
})

describe("compactSelection", () => {
  it("drops cleared keys and keeps everything set", () => {
    expect(
      compactSelection({
        source: { kind: "auto" },
        sizeClassId: undefined,
        localContainer: false,
        updatedAt: 3,
      })
    ).toEqual({ source: { kind: "auto" }, localContainer: false, updatedAt: 3 })
  })
})
