/** @jest-environment jsdom */

const client = {
  fetchEnvironmentCatalog: jest.fn(),
  environmentDeclarationRead: jest.fn(),
  environmentDriverStatus: jest.fn(),
  fetchEnvironmentApprovals: jest.fn(),
  environmentApprovalApprove: jest.fn(),
  environmentApprovalRevoke: jest.fn(),
  environmentEgressGrantCreate: jest.fn(),
  environmentImageInspect: jest.fn(),
  environmentBuildStart: jest.fn(),
  environmentBuildGet: jest.fn(),
  environmentBuildCancel: jest.fn(),
  environmentPortsList: jest.fn(),
}

jest.mock("@/lib/project-environment/environment-client", () => {
  const actual = jest.requireActual("@/lib/project-environment/environment-client")
  return {
    ...actual,
    environmentPortsList: (...args: unknown[]) => client.environmentPortsList(...args),
    environmentBuildStart: (...args: unknown[]) => client.environmentBuildStart(...args),
    environmentBuildGet: (...args: unknown[]) => client.environmentBuildGet(...args),
    environmentBuildCancel: (...args: unknown[]) => client.environmentBuildCancel(...args),
    fetchEnvironmentCatalog: (...args: unknown[]) => client.fetchEnvironmentCatalog(...args),
    environmentDeclarationRead: (...args: unknown[]) => client.environmentDeclarationRead(...args),
    environmentDriverStatus: (...args: unknown[]) => client.environmentDriverStatus(...args),
    fetchEnvironmentApprovals: (...args: unknown[]) => client.fetchEnvironmentApprovals(...args),
    environmentApprovalApprove: (...args: unknown[]) => client.environmentApprovalApprove(...args),
    environmentApprovalRevoke: (...args: unknown[]) => client.environmentApprovalRevoke(...args),
    environmentEgressGrantCreate: (...args: unknown[]) =>
      client.environmentEgressGrantCreate(...args),
    environmentImageInspect: (...args: unknown[]) => client.environmentImageInspect(...args),
  }
})

jest.mock("@/lib/tauri", () => ({
  ...jest.requireActual("@/lib/tauri"),
  isTauri: jest.fn(() => false),
}))
jest.mock("@/lib/tauri/opener", () => ({ openExternal: jest.fn() }))
jest.mock("@/lib/tauri/transport-routing", () => ({
  ...jest.requireActual("@/lib/tauri/transport-routing"),
  getActiveRemoteEndpoint: jest.fn(() => null),
}))
jest.mock("@/lib/codeserver/remote-relay", () => ({
  ensureRemotePortRelay: jest.fn(),
  ensureLocalPortRelay: jest.fn(),
  stopRemotePortRelay: jest.fn(async () => undefined),
}))
import { isTauri } from "@/lib/tauri"
import { openExternal } from "@/lib/tauri/opener"
import { ensureLocalPortRelay, stopRemotePortRelay } from "@/lib/codeserver/remote-relay"
import { __resetRoutingForTests, setActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"
import type { Transport } from "@/lib/tauri/transport-types"

import { act, renderHook, waitFor } from "@testing-library/react"

import {
  useProjectRuntimeEnvironment,
  useWorkspaceRuntime,
  type UseProjectRuntimeEnvironmentInput,
} from "./use-project-runtime-environment"
import type { RunEnvironmentSources } from "@/lib/sandbox/run-environment"
import { useProjectStore } from "@/stores/project/project-store"
import type { EnvironmentCatalogView } from "@/types/sandbox/environment-catalog"
import { environmentDeclarationDigest } from "@/lib/project-environment/environment-declaration"
import { declarationRuntimeFieldsDigest } from "@/lib/project-environment/environment-spec-digest"
import { parseDevcontainer } from "@/lib/project-environment/devcontainer"

const DIGEST = `sha256:${"a".repeat(64)}`
/** What the Host says of the checkout: the remote as it keys an approval. */
const REPOSITORY = { remote: "github.com/acme/app", commitSha: "c".repeat(40) }
const DEVCONTAINER = JSON.stringify({ image: "python:3.12-slim" })

function catalog(over: Partial<EnvironmentCatalogView> = {}): EnvironmentCatalogView {
  return {
    poolEnabled: true,
    multiTenant: false,
    floor: "container",
    defaultEntryId: "default",
    entries: [
      {
        id: "default",
        scope: "baseline",
        label: "Default",
        image: { registry: "ghcr.io", repository: "cognia/runner", digest: DIGEST },
        effectiveFloor: "container",
        sizeClassIds: ["small"],
        source: "manual",
      },
    ],
    rejected: [],
    sizeClasses: [
      {
        id: "small",
        label: "Small",
        cpuMillis: 1000,
        memoryMib: 2048,
        ephemeralStorageMib: 8192,
        volumeMib: 20480,
      },
    ],
    egressPresets: [],
    bundle: { current: { digest: DIGEST, releaseTag: "v1" }, retained: [] },
    ...over,
  }
}

const sources: RunEnvironmentSources = {
  host: async () => ({ alwaysOn: false, multiTenant: false }),
  selection: async () => ({ runtime: undefined, policy: undefined }),
  catalog: async () => catalog(),
  declarationFiles: async () => ({ files: [], searched: [] }),
  workspaceConfig: async () => ({ kind: "absent" }),
  restricted: async () => false,
  serverApprovals: async () => [],
  deviceApproval: async () => undefined,
}

function input(
  over: Partial<UseProjectRuntimeEnvironmentInput> = {}
): UseProjectRuntimeEnvironmentInput {
  return {
    projectId: "prj1",
    executionRoot: "/repo",
    project: { roots: [{ id: "r1", path: "/repo", isPrimary: true }] },
    ...over,
  }
}

beforeEach(() => {
  __resetRoutingForTests()
  clearActiveRuntimeTargetContext()
  ;(isTauri as jest.Mock).mockReturnValue(false)
  ;(ensureLocalPortRelay as jest.Mock).mockReset()
  ;(stopRemotePortRelay as jest.Mock).mockClear()
  ;(openExternal as jest.Mock).mockClear()
  for (const mock of Object.values(client)) mock.mockReset()
  client.fetchEnvironmentCatalog.mockResolvedValue(catalog())
  client.environmentPortsList.mockResolvedValue([])
  client.environmentDeclarationRead.mockResolvedValue({ files: [], searched: [] })
  client.environmentDriverStatus.mockResolvedValue({
    driver: "docker",
    deploymentId: "dep",
    instanceId: "inst",
    multiTenant: false,
    isolationFloor: "container",
    availableTiers: ["container"],
    reachable: true,
    bundles: [],
  })
  client.fetchEnvironmentApprovals.mockResolvedValue([])
})

describe("useProjectRuntimeEnvironment", () => {
  it("clears a stale declaration after a failed read, then recovers", async () => {
    const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))
    await waitFor(() => expect(result.current.files).toBeDefined())
    client.environmentDeclarationRead.mockRejectedValueOnce(new Error("checkout unavailable"))
    await act(async () => {
      await result.current.reload()
    })
    expect(result.current.files).toBeUndefined()
    expect(result.current.error).toBe("checkout unavailable")
    expect(result.current.loading).toBe(false)
    await act(async () => {
      await result.current.reload()
    })
    expect(result.current.files).toBeDefined()
    expect(result.current.error).toBeUndefined()
  })

  it("reads no declaration files of an untrusted checkout, and says it is not trusted", async () => {
    const { result } = renderHook(() =>
      useProjectRuntimeEnvironment(input(), { ...sources, restricted: async () => true })
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(client.environmentDeclarationRead).not.toHaveBeenCalled()
    expect(result.current.declaration).toEqual({ kind: "restricted" })
  })

  it("does not retain the previous Host catalog and driver when reloading offline", async () => {
    const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.catalog).toBeDefined()
    expect(result.current.driver).toBeDefined()
    client.fetchEnvironmentCatalog.mockRejectedValueOnce(new Error("Host offline"))
    await act(async () => {
      await result.current.reload()
    })
    expect(result.current.catalog).toBeUndefined()
    expect(result.current.driver).toBeUndefined()
    expect(result.current.error).toBe("Host offline")
  })

  it("reports a workspace resolver failure and finishes loading", async () => {
    let fail = false
    const from: RunEnvironmentSources = {
      ...sources,
      workspaceConfig: async () => {
        if (fail) throw new Error("trust database unavailable")
        return { kind: "absent" }
      },
    }
    const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), from))
    await waitFor(() => expect(result.current.loading).toBe(false))
    fail = true
    await act(async () => {
      await result.current.reload()
    })
    expect(result.current.loading).toBe(false)
    expect(result.current.error).toBe("trust database unavailable")
  })

  it("asks nothing while there is no Host to ask", async () => {
    const { result, rerender } = renderHook(
      ({ enabled }) => useProjectRuntimeEnvironment(input({ enabled }), sources),
      { initialProps: { enabled: false } }
    )
    await act(async () => undefined)
    expect(client.fetchEnvironmentCatalog).not.toHaveBeenCalled()
    rerender({ enabled: true })
    await waitFor(() => expect(result.current.catalog).toBeDefined())
  })

  it("finds the project by itself, and reads nothing of one that is not trusted", async () => {
    useProjectStore.setState({
      projects: [{ id: "prj1", roots: [{ id: "r1", path: "/repo", isPrimary: true }] }] as never,
    })
    const { result } = renderHook(() => useWorkspaceRuntime("prj1", "/repo", true))
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.declaration).toEqual({ kind: "restricted" })
    expect(client.environmentDeclarationRead).not.toHaveBeenCalled()
    expect(client.fetchEnvironmentCatalog).toHaveBeenCalledTimes(1)
  })

  it("can inspect a project without a checkout or optional host status", async () => {
    client.environmentDriverStatus.mockRejectedValue(new Error("driver offline"))
    client.fetchEnvironmentApprovals.mockRejectedValue(new Error("ledger offline"))
    const { result } = renderHook(() =>
      useProjectRuntimeEnvironment(input({ executionRoot: undefined }), sources)
    )
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(client.environmentDeclarationRead).not.toHaveBeenCalled()
    expect(result.current.driver).toBeUndefined()
    expect(result.current.approvals).toEqual([])
    expect(result.current.declaration).toEqual({ kind: "absent" })
  })

  it("loads the catalog, the driver and the approvals for an enabled pool", async () => {
    const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.poolEnabled).toBe(true)
    expect(result.current.driver?.driver).toBe("docker")
    expect(client.fetchEnvironmentApprovals).toHaveBeenCalledWith(
      "prj1",
      expect.objectContaining({ call: expect.any(Function) })
    )
  })

  // Q39. A deployment that never opted in is not an error, and the panel must
  // not ask the driver or the ledger about a pool that does not exist.
  it("reports a pool-off deployment as off, not as a failure", async () => {
    client.fetchEnvironmentCatalog.mockRejectedValue({
      code: "sandbox_pool_disabled",
      message: "off",
    })
    const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.poolEnabled).toBe(false)
    expect(result.current.error).toBeUndefined()
    expect(client.environmentDriverStatus).not.toHaveBeenCalled()
    expect(client.fetchEnvironmentApprovals).not.toHaveBeenCalled()
  })

  it("surfaces a catalog read that failed for another reason", async () => {
    client.fetchEnvironmentCatalog.mockRejectedValue(new Error("host down"))
    const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))

    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.error).toBe("host down")
  })

  // The preview runs the real resolver with the UNSAVED selection, so what the
  // panel shows is what a run would do — not a re-implementation of it.
  describe("approving a declaration", () => {
    async function declared() {
      const parsed = parseDevcontainer(DEVCONTAINER, ".devcontainer.json")
      if (!parsed.ok) throw new Error("fixture does not parse")
      return parsed.declaration
    }

    beforeEach(() => {
      client.environmentDeclarationRead.mockResolvedValue({
        files: [
          {
            path: "/repo/.devcontainer.json",
            relativePath: ".devcontainer.json",
            file: "devcontainer",
            contents: DEVCONTAINER,
            bytesSha256: "b".repeat(64),
          },
        ],
        searched: [".devcontainer.json"],
        repository: REPOSITORY,
      })
      client.environmentImageInspect.mockResolvedValue({
        registry: "docker.io",
        repository: "library/python",
        digest: DIGEST,
        mediaType: "application/vnd.oci.image.index.v1+json",
        platforms: [],
      })
      client.environmentApprovalApprove.mockResolvedValue({})
    })

    // What the person approves is what runs: the tag is resolved to the
    // digest it names now, and the runtime fields are digested the way the
    // resolver will digest them once the declaration is the source.
    it("pins the tag to a digest and records the digests admission compares", async () => {
      const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))
      await waitFor(() => expect(result.current.declaration.kind).toBe("declared"))

      await act(() => result.current.approve())

      const declaration = await declared()
      expect(client.environmentImageInspect).toHaveBeenCalledWith(
        "docker.io/library/python:3.12-slim",
        expect.objectContaining({ call: expect.any(Function) })
      )
      expect(client.environmentApprovalApprove).toHaveBeenCalledWith(
        {
          id: expect.stringMatching(/^env-approval:/),
          projectId: "prj1",
          normalizedRemote: REPOSITORY.remote,
          path: ".devcontainer.json",
          declarationDigest: await environmentDeclarationDigest(declaration),
          resolvedImage: { registry: "docker.io", repository: "library/python", digest: DIGEST },
          runtimeFieldsDigest: await declarationRuntimeFieldsDigest(declaration),
        },
        expect.objectContaining({ call: expect.any(Function) })
      )
      expect(result.current.error).toBeUndefined()
    })

    // Such an approval names no repository, and no run is admitted under it.
    it("approves nothing in a folder without a remote and a commit", async () => {
      const read = await client.environmentDeclarationRead()
      client.environmentDeclarationRead.mockResolvedValue({ ...read, repository: undefined })
      const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))
      await waitFor(() => expect(result.current.declaration.kind).toBe("declared"))
      await act(() => result.current.approve())
      expect(client.environmentApprovalApprove).not.toHaveBeenCalled()
    })

    // A registry that refuses must leave nothing approved and say why.
    it("approves nothing when the image cannot be resolved", async () => {
      client.environmentImageInspect.mockRejectedValue({
        code: "catalog_registry_not_allowlisted",
        message: "docker.io/library/python is not on this deployment's registry allowlist",
      })
      const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))
      await waitFor(() => expect(result.current.declaration.kind).toBe("declared"))

      await act(() => result.current.approve())

      expect(client.environmentApprovalApprove).not.toHaveBeenCalled()
      expect(result.current.error).toMatch(/allowlist/)
      expect(result.current.busy).toBe(false)
    })
  })

  it("revokes an approval and reloads the ledger", async () => {
    client.environmentApprovalRevoke.mockResolvedValue({})
    const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))
    await waitFor(() => expect(result.current.loading).toBe(false))
    client.fetchEnvironmentApprovals.mockClear()

    await act(() => result.current.revoke("apr1"))

    expect(client.environmentApprovalRevoke).toHaveBeenCalledWith(
      "apr1",
      expect.objectContaining({ call: expect.any(Function) })
    )
    expect(client.fetchEnvironmentApprovals).toHaveBeenCalled()
  })

  it("requests an egress grant for this project", async () => {
    client.environmentEgressGrantCreate.mockResolvedValue({})
    const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))
    await waitFor(() => expect(result.current.loading).toBe(false))

    await act(() => result.current.grantEgress("allowlist", ["pypi.org"]))

    expect(client.environmentEgressGrantCreate).toHaveBeenCalledWith(
      {
        id: expect.stringMatching(/^egress-grant:/),
        projectId: "prj1",
        tier: "allowlist",
        domains: ["pypi.org"],
      },
      expect.objectContaining({ call: expect.any(Function) })
    )
  })
})

describe("build-backed declarations", () => {
  async function renderBuild() {
    const contents = JSON.stringify({ build: { dockerfile: "Dockerfile" } })
    client.environmentDeclarationRead.mockResolvedValue({
      files: [
        {
          relativePath: ".devcontainer.json",
          path: "/repo/.devcontainer.json",
          file: "devcontainer",
          contents,
          bytesSha256: "b".repeat(64),
        },
      ],
      searched: [],
      repository: REPOSITORY,
    })
    const hook = renderHook(() => useProjectRuntimeEnvironment(input(), sources))
    await waitFor(() => expect(hook.result.current.declaration.kind).toBe("declared"))
    const declaration = hook.result.current.declaration
    if (declaration.kind !== "declared") throw new Error("missing declaration")
    const record = {
      buildKey: "a".repeat(64),
      imageId: DIGEST,
      projectId: "prj1",
      commitSha: "c".repeat(40),
      declarationPath: ".devcontainer.json",
      declarationDigest: declaration.digest,
      declarationBytesSha256: "b".repeat(64),
      runtimeConfiguration: {
        containerEnv: { FEATURE: "yes" },
        postCreateCommands: ["feature-init"],
      },
      sourceHash: "s",
      cliVersion: "0.80.0",
      platform: "linux/arm64",
      createdAt: 1,
    }
    return { ...hook, record }
  }

  it("requires a successful build and approves its immutable identity without a registry lookup", async () => {
    const { result, record } = await renderBuild()
    await act(() => result.current.approve())
    expect(client.environmentApprovalApprove).not.toHaveBeenCalled()
    client.environmentBuildStart.mockResolvedValue({
      jobId: "job",
      projectId: "prj1",
      status: "succeeded",
      record,
    })
    await act(() => result.current.buildEnvironment())
    expect(client.environmentBuildStart).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "prj1",
        cwd: "/repo",
        declarationBytesSha256: "b".repeat(64),
        declarationDigest: record.declarationDigest,
        commitSha: "c".repeat(40),
      }),
      expect.objectContaining({ call: expect.any(Function) })
    )
    await act(() => result.current.approve())
    expect(client.environmentApprovalApprove).toHaveBeenCalledWith(
      expect.objectContaining({ buildKey: record.buildKey }),
      expect.objectContaining({ call: expect.any(Function) })
    )
    expect(client.environmentApprovalApprove.mock.calls[0][0]).not.toHaveProperty("resolvedImage")
    expect(client.environmentApprovalApprove.mock.calls[0][0].runtimeFieldsDigest).toBe(
      await declarationRuntimeFieldsDigest({
        containerEnv: { FEATURE: "yes" },
        lifecycleCommands: {
          postCreate: { kind: "sequence", commands: [{ kind: "shell", command: "feature-init" }] },
        },
        forwardPorts: [],
      })
    )
    expect(client.environmentImageInspect).not.toHaveBeenCalled()
  })

  it("refuses a successful response belonging to another commit", async () => {
    const { result, record } = await renderBuild()
    client.environmentBuildStart.mockResolvedValue({
      jobId: "job",
      projectId: "prj1",
      status: "succeeded",
      record: { ...record, commitSha: "d".repeat(40) },
    })
    await act(() => result.current.buildEnvironment())
    await act(() => result.current.approve())
    expect(client.environmentApprovalApprove).not.toHaveBeenCalled()
  })

  it("cancels a job returned after the panel unmounts", async () => {
    const { result, unmount } = await renderBuild()
    let resolve!: (value: unknown) => void
    client.environmentBuildStart.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done
        })
    )
    let pending!: Promise<void>
    act(() => {
      pending = result.current.buildEnvironment()
    })
    unmount()
    await act(async () => {
      resolve({ projectId: "prj1", jobId: "late", status: "building" })
      await pending
    })
    expect(client.environmentBuildCancel).toHaveBeenCalledWith("prj1", "late")
  })
})

describe("a repository with several Dev Containers", () => {
  const USUAL = ".devcontainer/devcontainer.json"
  const PYTHON = ".devcontainer/python/devcontainer.json"
  const RUST = ".devcontainer/rust/devcontainer.json"
  const COMMIT = REPOSITORY.commitSha
  const checkout = (contents: string, ...paths: string[]) =>
    client.environmentDeclarationRead.mockResolvedValue({
      files: paths.map((relativePath) => ({
        relativePath,
        path: `/repo/${relativePath}`,
        file: "devcontainer",
        contents,
        bytesSha256: "b".repeat(64),
      })),
      searched: [],
      repository: REPOSITORY,
    })
  const named = (path: string) => ({ kind: "devcontainer" as const, path })
  function render(source?: UseProjectRuntimeEnvironmentInput["source"]) {
    const hook = renderHook(
      (props: { source?: UseProjectRuntimeEnvironmentInput["source"] }) =>
        useProjectRuntimeEnvironment(input(props), sources),
      { initialProps: { source } }
    )
    const shows = (path: string) =>
      waitFor(() =>
        expect(hook.result.current.declaration).toMatchObject({ declaration: { path } })
      )
    const choose = async (path: string) => {
      hook.rerender({ source: named(path) })
      await shows(path)
    }
    return { ...hook, shows, choose }
  }
  const digestShown = (hook: ReturnType<typeof render>) => {
    const { declaration } = hook.result.current
    if (declaration.kind !== "declared") throw new Error("not declared")
    return declaration.digest
  }

  it("shows and approves the one the environment names, also while that is edited", async () => {
    checkout(DEVCONTAINER, USUAL, PYTHON)
    client.environmentImageInspect.mockResolvedValue({
      registry: "docker.io",
      repository: "library/python",
      digest: DIGEST,
    })
    client.environmentApprovalApprove.mockResolvedValue({})
    const hook = render()
    await hook.shows(USUAL)
    const usual = digestShown(hook)

    await hook.choose(PYTHON)
    expect(digestShown(hook)).not.toBe(usual)
    await act(() => hook.result.current.approve())
    expect(client.environmentApprovalApprove).toHaveBeenCalledTimes(1)
    expect(client.environmentApprovalApprove).toHaveBeenCalledWith(
      expect.objectContaining({ path: PYTHON, declarationDigest: digestShown(hook) }),
      expect.anything()
    )
  })

  it("says that the named file is not in this checkout", async () => {
    checkout(DEVCONTAINER, USUAL)
    const { result } = render(named(PYTHON))
    await waitFor(() =>
      expect(result.current.declaration).toEqual({ kind: "missing", path: PYTHON })
    )
  })

  it("keeps the build of each to itself, and lets both run", async () => {
    checkout(JSON.stringify({ build: { dockerfile: "Dockerfile" } }), PYTHON, RUST)
    const jobs = new Map<string, { status: string }>()
    const state = (jobId: string) => ({
      jobId,
      projectId: "prj1",
      ...jobs.get(jobId)!,
      ...(jobs.get(jobId)!.status === "succeeded" && {
        record: {
          buildKey: "a".repeat(64),
          imageId: DIGEST,
          projectId: "prj1",
          commitSha: COMMIT,
          declarationPath: jobId,
          declarationDigest: digests.get(jobId),
          runtimeConfiguration: {},
        },
      }),
    })
    const digests = new Map<string, string>()
    client.environmentBuildStart.mockImplementation(
      async (request: { declarationPath: string; declarationDigest: string }) => {
        jobs.set(request.declarationPath, { status: "building" })
        digests.set(request.declarationPath, request.declarationDigest)
        return state(request.declarationPath)
      }
    )
    client.environmentBuildGet.mockImplementation(async ({ jobId }: { jobId: string }) =>
      state(jobId)
    )
    client.environmentBuildCancel.mockImplementation(async (_project: string, jobId: string) => {
      jobs.set(jobId, { status: "cancelled" })
      return state(jobId)
    })
    client.environmentApprovalApprove.mockResolvedValue({})

    const hook = render(named(PYTHON))
    await hook.shows(PYTHON)
    let python!: Promise<void>
    await act(async () => {
      python = hook.result.current.buildEnvironment()
    })
    expect(hook.result.current).toMatchObject({ busy: true, build: { status: "building" } })

    await hook.choose(RUST)
    expect(hook.result.current.build).toBeUndefined()
    expect(hook.result.current.busy).toBe(false)
    await act(() => hook.result.current.approve())
    expect(client.environmentApprovalApprove).not.toHaveBeenCalled()

    let rust!: Promise<void>
    await act(async () => {
      rust = hook.result.current.buildEnvironment()
    })
    await act(() => hook.result.current.cancelBuild())
    expect(client.environmentBuildCancel).toHaveBeenCalledTimes(1)
    expect(client.environmentBuildCancel).toHaveBeenCalledWith("prj1", RUST)

    jobs.set(PYTHON, { status: "succeeded" })
    await act(async () => {
      await Promise.all([python, rust])
    })
    expect(hook.result.current).toMatchObject({ busy: false, build: { status: "cancelled" } })
    await hook.choose(PYTHON)
    expect(hook.result.current.build?.status).toBe("succeeded")
    await act(() => hook.result.current.approve())
    expect(client.environmentApprovalApprove).toHaveBeenCalledWith(
      expect.objectContaining({ path: PYTHON, buildKey: "a".repeat(64) }),
      expect.anything()
    )
  })

  it("can be built again after its progress was lost", async () => {
    checkout(JSON.stringify({ build: { dockerfile: "Dockerfile" } }), PYTHON)
    client.environmentBuildStart.mockResolvedValue({
      jobId: "job",
      projectId: "prj1",
      status: "building",
    })
    client.environmentBuildGet.mockRejectedValue(new Error("connection lost"))
    const hook = render(named(PYTHON))
    await hook.shows(PYTHON)
    await act(() => hook.result.current.buildEnvironment())
    expect(hook.result.current).toMatchObject({ busy: false, error: "connection lost" })
    expect(hook.result.current.build).toBeUndefined()
  })
})

it("opens an admitted local port through the native relay and disposes it on close", async () => {
  ;(isTauri as jest.Mock).mockReturnValue(true)
  const port = {
    projectId: "prj1",
    containerId: "container",
    port: 3000,
    path: "/api/environment/ports/prj1/container/3000/",
  }
  client.environmentPortsList.mockResolvedValue([port])
  ;(ensureLocalPortRelay as jest.Mock).mockResolvedValue({
    port: 50000,
    url: "http://127.0.0.1:50000/",
  })
  const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))
  await waitFor(() => expect(result.current.ports).toEqual([port]))
  await act(() => result.current.openPort(port))
  expect(ensureLocalPortRelay).toHaveBeenCalledWith(
    { projectId: "prj1", containerId: "container", port: 3000 },
    expect.stringMatching(/^environment-port:/)
  )
  expect(openExternal).toHaveBeenCalledWith("http://127.0.0.1:50000/")
  await act(() => result.current.closePort(port.path))
  expect(stopRemotePortRelay).toHaveBeenCalledWith(expect.stringMatching(/^environment-port:/))
  expect(result.current.openedPorts).toEqual({})
})

describe("Host switching (F9)", () => {
  function fakeRemote(): Transport {
    return { call: jest.fn(), subscribe: jest.fn(() => () => undefined) }
  }

  it("clears Host A state, discards delayed Host A reload responses, and reloads on Host B", async () => {
    const hostA = fakeRemote()
    const hostB = fakeRemote()
    setActiveRemoteTransport(hostA)
    client.environmentDriverStatus.mockResolvedValueOnce({
      driver: "docker-host-a",
      deploymentId: "dep-a",
      instanceId: "inst-a",
      multiTenant: false,
      isolationFloor: "container",
      availableTiers: ["container"],
      reachable: true,
      bundles: [],
    })

    const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))
    await waitFor(() => expect(result.current.driver?.driver).toBe("docker-host-a"))

    let resolveHostB!: (value: EnvironmentCatalogView) => void
    client.fetchEnvironmentCatalog.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHostB = resolve
        })
    )
    client.environmentDriverStatus.mockResolvedValueOnce({
      driver: "k8s-host-b",
      deploymentId: "dep-b",
      instanceId: "inst-b",
      multiTenant: true,
      isolationFloor: "gvisor",
      availableTiers: ["gvisor"],
      reachable: true,
      bundles: [],
    })

    act(() => {
      setActiveRemoteTransport(hostB)
    })

    // Host A state is cleared immediately while Host B is loading.
    expect(result.current.loading).toBe(true)
    expect(result.current.driver).toBeUndefined()
    expect(result.current.catalog).toBeUndefined()

    await act(async () => {
      resolveHostB(catalog({ defaultEntryId: "host-b-default" }))
    })
    await waitFor(() => expect(result.current.driver?.driver).toBe("k8s-host-b"))
    expect(result.current.catalog?.defaultEntryId).toBe("host-b-default")
  })

  it("cancels an in-flight build on Host A's pinned transport rather than Host B when switching Hosts", async () => {
    const hostA = fakeRemote()
    const hostB = fakeRemote()
    setActiveRemoteTransport(hostA)
    const contents = JSON.stringify({ build: { dockerfile: "Dockerfile" } })
    client.environmentDeclarationRead.mockResolvedValue({
      files: [
        {
          relativePath: ".devcontainer.json",
          path: "/repo/.devcontainer.json",
          file: "devcontainer",
          contents,
          bytesSha256: "b".repeat(64),
        },
      ],
      searched: [],
      repository: REPOSITORY,
    })
    client.environmentBuildCancel.mockResolvedValue({
      jobId: "job-a",
      projectId: "prj1",
      status: "cancelled",
    })
    let resolveStart!: (value: unknown) => void
    client.environmentBuildStart.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStart = resolve
        })
    )

    const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))
    await waitFor(() => expect(result.current.declaration.kind).toBe("declared"))

    let pendingBuild!: Promise<void>
    act(() => {
      pendingBuild = result.current.buildEnvironment()
    })

    act(() => {
      setActiveRemoteTransport(hostB)
    })

    await act(async () => {
      resolveStart({ projectId: "prj1", jobId: "job-a", status: "building" })
      await pendingBuild
    })

    // Must pass Host A's pinned transport so cancel reaches Host A, not Host B.
    expect(client.environmentBuildCancel).toHaveBeenCalledWith("prj1", "job-a", hostA)
  })

  it("aborts approval if a paired client switches Hosts between image inspect and approve", async () => {
    setActiveRuntimeTargetContext("acct-01", "tgt-a", 1)
    client.environmentDeclarationRead.mockResolvedValue({
      files: [
        {
          path: "/repo/.devcontainer.json",
          relativePath: ".devcontainer.json",
          file: "devcontainer",
          contents: DEVCONTAINER,
          bytesSha256: "b".repeat(64),
        },
      ],
      searched: [".devcontainer.json"],
      repository: REPOSITORY,
    })
    client.environmentImageInspect.mockImplementationOnce(async () => {
      setActiveRuntimeTargetContext("acct-01", "tgt-b", 2)
      return {
        registry: "docker.io",
        repository: "library/python",
        digest: DIGEST,
        mediaType: "application/vnd.oci.image.index.v1+json",
        platforms: [],
      }
    })

    const { result } = renderHook(() => useProjectRuntimeEnvironment(input(), sources))
    await waitFor(() => expect(result.current.declaration.kind).toBe("declared"))

    await act(() => result.current.approve())
    expect(client.environmentApprovalApprove).not.toHaveBeenCalled()
  })
})
