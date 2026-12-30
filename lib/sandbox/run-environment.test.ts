/**
 * `next-intl` ships ESM Jest does not transform, so the runtime translator is
 * replaced here. `environment-outcome-message.test.ts` covers the table; this
 * suite only needs A message, plus the case where there is none.
 */

const translate = jest.fn(async (): Promise<(key: string) => string> => (key) => `t:${key}`)
jest.mock("@/lib/workspace/environment-source", () => ({
  workspaceEnvironmentChoice: jest.fn(),
}))
jest.mock("@/stores/project/project-store", () => ({ useProjectStore: { getState: jest.fn() } }))
jest.mock("@/lib/workspace/approvals", () => ({ getWorkspaceApproval: jest.fn() }))
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: () => translate(),
}))

import {
  __resetRunEnvironmentForTests,
  applicableApproval,
  defaultRunEnvironmentSources,
  agentNeedsRespawn,
  assertRunEnvironmentPlaced,
  onRunEnvironmentOutcome,
  placeAgentRun,
  placeOnTarget,
  prepareRunEnvironment,
  recordHostRun,
  recordRunEnvironmentOutcome,
  RunEnvironmentRefusedError,
  runEnvironmentOutcome,
  type RunEnvironmentRequest,
  type RunEnvironmentSources,
} from "./run-environment"
import {
  __resetSpawnPlacementsForTests,
  holdPersonSpawn,
  pendingSpawnPlacementIds,
  registerSpawnPlacement,
  spawnPlacementFor,
  withSpawnPlacement,
} from "./spawn-placement-registry"
import type { EnvironmentDeclarationVerdict } from "@/lib/project-environment/read-environment-declaration"
import type { WorkspaceRepositoryConfigV1 } from "@/lib/project-environment/workspace-config"
import type { WorkspaceConfigVerdict } from "@/lib/project-environment/workspace-config-trust"
import type { EnvironmentCatalogView } from "@/types/sandbox/environment-catalog"
import type { SandboxPlacement } from "@cognia/plugin-contract/types/sandbox/environment-spec"
import type { SandboxProviderView } from "@/types/sandbox/remote-sandboxes"
import { parseDevcontainer } from "@/lib/project-environment/devcontainer"
import type { ApprovalRecord, DriverStatus } from "@/lib/project-environment/environment-client"
import { environmentDeclarationDigest } from "@/lib/project-environment/environment-declaration"
import type {
  ProjectRuntimeSelection,
  RunTarget,
} from "@cognia/plugin-contract/types/project-environment"
import {
  FOLLOWS_HOST,
  type RunHost,
  type RunPlaceInput,
} from "@/lib/project-environment/runtime-selection"
import { transport } from "@/lib/tauri/transport-instance"
import { setActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import type { Transport } from "@/lib/tauri/transport-types"
import { useProjectStore } from "@/stores/project/project-store"
import { getWorkspaceApproval } from "@/lib/workspace/approvals"
import { workspaceEnvironmentChoice } from "@/lib/workspace/environment-source"

const DIGEST = `sha256:${"a".repeat(64)}`
const DECLARATION_DIGEST = "d".repeat(64)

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
    egressPresets: [{ id: "npm", label: "npm", domains: ["registry.npmjs.org"] }],
    bundle: { current: { digest: DIGEST, releaseTag: "v1" }, retained: [] },
    ...over,
  }
}

function request(over: Partial<RunEnvironmentRequest> = {}): RunEnvironmentRequest {
  return {
    agentId: "agent-1",
    projectId: "prj1",
    project: { roots: [{ id: "r1", path: "/repo", isPrimary: true }] },
    executionRoot: "/repo",
    surface: "interactive",
    ...over,
  }
}

const DESKTOP: RunHost = { alwaysOn: false, multiTenant: false }
const SERVER: RunHost = { alwaysOn: true, multiTenant: false }
const SHARED: RunHost = { alwaysOn: true, multiTenant: true }

function runtime(over: Partial<ProjectRuntimeSelection> = {}): RunPlaceInput {
  return { runtime: { ...FOLLOWS_HOST, ...over }, policy: undefined }
}

/** An always-on Host, whose own default is a sandbox it can do without. */
function sources(over: Partial<RunEnvironmentSources> = {}): RunEnvironmentSources {
  return {
    selection: async () => runtime(),
    host: async () => SERVER,
    catalog: async () => catalog(),
    declarationFiles: async () => ({ files: [], searched: [] }),
    workspaceConfig: async () => ({ kind: "absent" }),
    restricted: async () => false,
    serverApprovals: async () => [],
    deviceApproval: async () => undefined,
    ...over,
  }
}

const remoteHost = () =>
  ({ kind: "http", call: jest.fn(), subscribe: () => () => undefined }) as unknown as Transport

async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 0))
}

beforeEach(() => {
  setActiveRemoteTransport(null)
  __resetRunEnvironmentForTests()
  __resetSpawnPlacementsForTests()
})

it("reads the complete Host approval ledger on the production run path", async () => {
  const call = jest
    .spyOn(transport, "call")
    .mockResolvedValueOnce({ items: [], nextPageToken: "more" } as never)
    .mockResolvedValueOnce({ items: [{ id: "later-approval" }] } as never)
  try {
    await expect(defaultRunEnvironmentSources().serverApprovals("prj1")).resolves.toEqual([
      { id: "later-approval" },
    ])
    expect(call).toHaveBeenCalledTimes(2)
  } finally {
    call.mockRestore()
  }
})

it("keeps an empty project off and uses the production read and trust boundaries", async () => {
  jest.mocked(workspaceEnvironmentChoice).mockResolvedValue({ kind: "none" })
  jest
    .mocked(useProjectStore.getState)
    .mockReturnValue({ projects: [], load: async () => {} } as unknown as ReturnType<
      typeof useProjectStore.getState
    >)
  jest.mocked(getWorkspaceApproval).mockResolvedValue(undefined)
  const from = defaultRunEnvironmentSources()
  await expect(from.selection("empty")).resolves.toEqual({ runtime: undefined, policy: undefined })
  await expect(from.deviceApproval("/missing")).resolves.toBeUndefined()
  expect(getWorkspaceApproval).toHaveBeenCalledWith("/missing")
  await expect(
    from.workspaceConfig(request({ executionRoot: null }), jest.fn())
  ).resolves.toMatchObject({ kind: "absent" })
  await expect(from.restricted(request({ project: null }))).resolves.toBe(false)
  const files = { files: [], searched: [".devcontainer.json"] }
  const call = jest.spyOn(transport, "call").mockResolvedValue(files as never)
  try {
    await expect(from.declarationFiles("/repo")).resolves.toEqual(files)
    expect(call).toHaveBeenCalledWith("environment_declaration_read", { workspaceRoot: "/repo" })
    call.mockResolvedValue({
      items: [],
      rejected: [],
      poolEnabled: false,
      multiTenant: false,
      floor: "container",
      sizeClasses: [],
      egressPresets: [],
    } as never)
    await expect(from.catalog()).resolves.toMatchObject({ poolEnabled: false, entries: [] })
  } finally {
    call.mockRestore()
  }
})

it("runs in the chosen environment, and not at all when that one cannot be used", async () => {
  const environment = { runtime: { source: { kind: "auto" } }, policy: undefined }
  jest
    .mocked(workspaceEnvironmentChoice)
    .mockResolvedValue({ kind: "environment", environment } as never)
  const { selection } = defaultRunEnvironmentSources()
  const choice = { kind: "environment" as const, environmentId: "env-2" }
  await expect(selection("p1", choice)).resolves.toEqual(environment)
  expect(workspaceEnvironmentChoice).toHaveBeenLastCalledWith("p1", choice)

  jest
    .mocked(workspaceEnvironmentChoice)
    .mockResolvedValue({ kind: "unavailable", environmentId: "env-2", reason: "missing" })
  await expect(selection("p1", choice)).rejects.toMatchObject({ code: "environment_unavailable" })
})

describe("the off path", () => {
  // The most important property of this module: a run that is a process of
  // its Host must cost nothing. Not one Host call, not one filesystem read, not
  // one Dexie read.
  it.each([
    ["follows a desktop", runtime(), DESKTOP],
    ["selected nothing, on a desktop", { runtime: undefined, policy: undefined }, DESKTOP],
    ["is set to a Host process", runtime({ target: { kind: "process" } }), SERVER],
  ])("returns off without touching any other source when it %s", async (_what, project, host) => {
    const calls: string[] = []
    const watched = sources({
      selection: async () => {
        calls.push("selection")
        return project
      },
      host: async () => host,
      catalog: async () => {
        calls.push("catalog")
        return catalog()
      },
      declarationFiles: async () => {
        calls.push("declarationFiles")
        return { files: [], searched: [] }
      },
      workspaceConfig: async () => {
        calls.push("workspaceConfig")
        return { kind: "absent" }
      },
      restricted: async () => {
        calls.push("restricted")
        return false
      },
      serverApprovals: async () => {
        calls.push("serverApprovals")
        return []
      },
      deviceApproval: async () => {
        calls.push("deviceApproval")
        return undefined
      },
    })

    expect(await prepareRunEnvironment(request(), watched)).toEqual({ kind: "off" })
    expect(calls).toEqual(["selection"])
  })

  it("reads nothing of an untrusted checkout", async () => {
    const declarationFiles = jest.fn(async () => ({ files: [], searched: [] }))
    const workspaceConfig = jest.fn(async () => ({ kind: "absent" as const }))
    const prepared = await prepareRunEnvironment(
      request(),
      sources({ restricted: async () => true, declarationFiles, workspaceConfig })
    )
    expect(declarationFiles).not.toHaveBeenCalled()
    expect(workspaceConfig).not.toHaveBeenCalled()
    expect(prepared.kind).not.toBe("off")
  })

  it("asks for the session's own environment", async () => {
    const selection = jest.fn(async () => ({ runtime: undefined, policy: undefined }))
    const environment = { kind: "environment" as const, environmentId: "env-2" }
    await prepareRunEnvironment(request({ environment }), sources({ selection }))
    expect(selection).toHaveBeenCalledWith("prj1", environment)
  })
})

describe("where each Host puts a run", () => {
  const driverStatus = async () =>
    ({
      driver: "docker",
      deploymentId: "d",
      instanceId: "i",
      multiTenant: false,
      isolationFloor: "container",
      availableTiers: ["container"],
      reachable: true,
      bundles: [],
    }) satisfies DriverStatus
  const policy = { requiredRuntimeCapabilities: [], requireSandbox: true }
  const placed = (isolationMandatory: boolean) => ({
    kind: "placed",
    placement: { isolationMandatory },
    target: { kind: "local" },
  })

  // A02: `requireSandbox` on its own used to be a sandbox on an always-on Host
  // and nothing on a desktop.
  it("applies a project's demand for isolation without a selection on every Host", async () => {
    for (const host of [DESKTOP, SERVER, SHARED]) {
      await expect(
        prepareRunEnvironment(
          request(),
          sources({
            host: async () => host,
            selection: async () => ({ runtime: undefined, policy }),
            driverStatus,
          })
        )
      ).resolves.toMatchObject(placed(true))
    }
  })

  it("lets an always-on Host without a sandbox go on by itself, and a shared one not", async () => {
    const at = (host: RunHost) =>
      prepareRunEnvironment(
        request(),
        sources({
          host: async () => host,
          driverStatus,
          catalog: async () => catalog({ poolEnabled: false }),
        })
      )
    await expect(at(SERVER)).resolves.toMatchObject({
      kind: "fallback",
      code: "sandbox_fallback_pool_disabled",
    })
    await expect(at(SHARED)).resolves.toMatchObject({
      kind: "refused",
      code: "sandbox_pool_disabled",
    })
  })

  it("never swaps a named sandbox for a process of the Host", async () => {
    for (const target of [{ kind: "auto" }, { kind: "local" }] as const) {
      const from = (reachable: boolean) =>
        sources({
          host: async () => DESKTOP,
          selection: async () => runtime({ target }),
          driverStatus: async () => ({ ...(await driverStatus()), reachable }),
        })
      await expect(prepareRunEnvironment(request(), from(true))).resolves.toMatchObject(
        placed(true)
      )
      await expect(prepareRunEnvironment(request(), from(false))).resolves.toMatchObject({
        kind: "refused",
        code:
          target.kind === "local" ? "local_container_unavailable" : "sandbox_provider_unavailable",
      })
    }
  })

  it("refuses a Host process that the project or the Host rules out, reading nothing more", async () => {
    const catalogRead = jest.fn(async () => catalog())
    const at = (host: RunHost, project: RunPlaceInput) =>
      prepareRunEnvironment(
        request(),
        sources({ host: async () => host, selection: async () => project, catalog: catalogRead })
      )
    const process = runtime({ target: { kind: "process" } })
    await expect(at(SHARED, process)).resolves.toEqual({
      kind: "refused",
      code: "org_host_process_forbidden",
      notices: [],
    })
    await expect(at(SERVER, { ...process, policy })).resolves.toEqual({
      kind: "refused",
      code: "host_process_isolation_conflict",
      notices: [],
    })
    expect(catalogRead).not.toHaveBeenCalled()
  })

  it("keeps the container shell in a sandbox where the project's other work is not", async () => {
    for (const project of [runtime(), runtime({ target: { kind: "process" } })]) {
      const at = (requiresLocalDriver: boolean) =>
        prepareRunEnvironment(
          request({ requiresLocalDriver }),
          sources({ host: async () => DESKTOP, selection: async () => project, driverStatus })
        )
      await expect(at(false)).resolves.toEqual({ kind: "off" })
      await expect(at(true)).resolves.toMatchObject(placed(true))
    }
  })

  it("reads the catalog once, however often the answer needs it", async () => {
    const read = jest.fn(async () => catalog())
    await prepareRunEnvironment(
      request(),
      sources({
        host: async (from) => ({ alwaysOn: true, multiTenant: (await from()).multiTenant }),
        catalog: read,
      })
    )
    expect(read).toHaveBeenCalledTimes(1)
  })
})

describe("a catalog that cannot be read", () => {
  const unreachable = { code: "host_unreachable", message: "no route" }

  // Q40. Infrastructure, not policy: the run takes the existing path with a
  // reason a person can see rather than failing.
  it("falls back when the Host itself chose the sandbox", async () => {
    expect(
      await prepareRunEnvironment(
        request(),
        sources({
          catalog: async () => {
            throw unreachable
          },
        })
      )
    ).toEqual({ kind: "fallback", code: "sandbox_fallback_catalog_unreadable", notices: [] })
  })

  it("refuses instead when the project named a tier", async () => {
    expect(
      await prepareRunEnvironment(
        request(),
        sources({
          selection: async () => runtime({ isolationMinimum: "gvisor" }),
          catalog: async () => {
            throw unreachable
          },
        })
      )
    ).toEqual({ kind: "refused", code: "environment_catalog_unreadable", notices: [] })
  })

  // `sandbox_pool_disabled` is not a failure to read the catalog — it is the
  // catalog saying the deployment never opened the pool. Routing it through
  // `poolEnabled: false` means the resolver decides fall-back-or-refuse by the
  // same rule it uses for a Host that answered.
  it("routes the pool-off refusal through the resolver rather than its own rule", async () => {
    expect(
      await prepareRunEnvironment(
        request(),
        sources({
          catalog: async () => {
            throw { code: "sandbox_pool_disabled", message: "off" }
          },
        })
      )
    ).toEqual({ kind: "fallback", code: "sandbox_fallback_pool_disabled", notices: [] })
  })

  it("refuses the pool-off case when the execution policy requires a sandbox", async () => {
    const outcome = await prepareRunEnvironment(
      request(),
      sources({
        selection: async () => ({
          ...runtime(),
          policy: { requiredRuntimeCapabilities: [], requireSandbox: true },
        }),
        catalog: async () => {
          throw { code: "sandbox_pool_disabled", message: "off" }
        },
      })
    )
    expect(outcome).toEqual({ kind: "refused", code: "sandbox_pool_disabled", notices: [] })
  })
})

describe("resolution", () => {
  it("places a project that names no image on the deployment default", async () => {
    const outcome = await prepareRunEnvironment(request(), sources())

    expect(outcome.kind).toBe("placed")
    if (outcome.kind !== "placed") throw new Error("unreachable")
    expect(
      "digest" in outcome.placement.spec.image ? outcome.placement.spec.image.digest : undefined
    ).toBe(DIGEST)
    expect(outcome.placement.spec.source).toEqual({
      kind: "deployment-default",
      catalogEntryId: "default",
    })
    expect(outcome.placement.isolationMandatory).toBe(false)
  })

  // The execution root is where the declaration is read from, and a run with
  // none has no repository to declare anything: nothing should be read.
  it("skips the declaration entirely for a run with no execution root", async () => {
    let read = 0
    const outcome = await prepareRunEnvironment(
      request({ executionRoot: null }),
      sources({
        declarationFiles: async () => {
          read += 1
          return { files: [], searched: [] }
        },
      })
    )

    expect(read).toBe(0)
    expect(outcome.kind).toBe("placed")
  })

  // Only an APPROVED workspace.json may name setup that runs inside the
  // sandbox. Carrying an unapproved digest would seal a spec authorizing
  // commands nobody approved.
  it("seals the workspace-config digest only once that file is approved", async () => {
    // Only `kind` and `digest` are read on this path; the parsed config is
    // the workspace-config suite's subject.
    const config = { version: 1 } as unknown as WorkspaceRepositoryConfigV1
    const placed = async (kind: "approved" | "unapproved") => {
      const verdict: WorkspaceConfigVerdict = { kind, digest: "c".repeat(64), config }
      const outcome = await prepareRunEnvironment(
        request(),
        sources({ workspaceConfig: async () => verdict })
      )
      if (outcome.kind !== "placed") throw new Error(`expected placed, got ${outcome.kind}`)
      return outcome.placement.spec.workspaceConfigDigest
    }

    expect(await placed("approved")).toBe("c".repeat(64))
    expect(await placed("unapproved")).toBeUndefined()
  })
})

describe("sandbox targets (ADR-0221)", () => {
  // What a Host resolves on its own, with no place named.
  const FOLLOW = { kind: "follow" } as const
  const WORKSPACE = {
    remoteUrl: "https://github.com/acme/app.git",
    baseRef: "main",
    branch: "cognia/agent-1",
  }

  function view(id: string, over: Partial<SandboxProviderView> = {}): SandboxProviderView {
    return {
      id,
      driver: id === "local" ? "docker" : "e2b",
      remote: id !== "local",
      isDefault: false,
      reachable: true,
      availableTiers: ["container", "vm"],
      ...over,
    }
  }

  function status(providers: SandboxProviderView[]): () => Promise<DriverStatus> {
    return async () =>
      ({
        driver: "docker",
        deploymentId: "d",
        instanceId: "i",
        multiTenant: false,
        isolationFloor: "container",
        availableTiers: ["container"],
        reachable: true,
        bundles: [],
        providers,
      }) satisfies DriverStatus
  }

  function targeted(
    target: RunTarget,
    over: Partial<RunEnvironmentSources> = {},
    isolationMinimum?: "vm"
  ) {
    return sources({
      selection: async () => runtime({ target, ...(isolationMinimum ? { isolationMinimum } : {}) }),
      remoteWorkspace: async () => ({ ok: true, source: WORKSPACE }),
      ...over,
    })
  }

  it.each<[string, RunTarget, { catalog: number; status: number }]>([
    ["a process of the Host", { kind: "process" }, { catalog: 1, status: 0 }],
    ["wherever the Host puts it", FOLLOW, { catalog: 1, status: 1 }],
    ["any sandbox", { kind: "auto" }, { catalog: 1, status: 1 }],
    ["a local sandbox", { kind: "local" }, { catalog: 1, status: 1 }],
    ["one provider", { kind: "provider", providerId: "cloud" }, { catalog: 1, status: 1 }],
  ])("reads each Host answer once for %s, and again for the next run", async (_, target, once) => {
    let providers = [view("cloud", { isDefault: true })]
    const read = {
      catalog: jest.fn(async () => catalog()),
      status: jest.fn(() => status(providers)()),
    }
    const place = () =>
      prepareRunEnvironment(
        request(),
        targeted(target, {
          // An always-on Host says in its catalog whether an organization shares it.
          host: async (from) => ({ alwaysOn: true, multiTenant: (await from()).multiTenant }),
          catalog: read.catalog,
          driverStatus: read.status,
        })
      )
    const first = await place()
    expect(read.catalog).toHaveBeenCalledTimes(once.catalog)
    expect(read.status).toHaveBeenCalledTimes(once.status)

    // Nothing is kept between runs: a provider that went away is not used again.
    providers = [view("cloud", { isDefault: true, reachable: false }), view("local")]
    const second = await place()
    expect(read.catalog).toHaveBeenCalledTimes(once.catalog * 2)
    expect(read.status).toHaveBeenCalledTimes(once.status * 2)
    if (target.kind === "auto" || target.kind === "follow") {
      expect(first).toMatchObject({ target: { kind: "remote", providerId: "cloud" } })
      expect(second).toMatchObject({ target: { kind: "local" } })
    }
  })

  it("names no provider for a Host with only its own driver", async () => {
    const outcome = await prepareRunEnvironment(
      request(),
      targeted(FOLLOW, { driverStatus: status([]) })
    )
    expect(outcome.kind).toBe("placed")
    if (outcome.kind !== "placed") throw new Error("unreachable")
    expect(outcome.placement).not.toHaveProperty("provider")
    expect(outcome.placement).not.toHaveProperty("workspace")
    expect(outcome.target).toEqual({ kind: "local", reason: "attests-tier" })
  })

  it("sends auto to the default remote provider on a remote-only Host, with its workspace", async () => {
    const remoteWorkspace = jest.fn(async () => ({ ok: true as const, source: WORKSPACE }))
    const outcome = await prepareRunEnvironment(
      request(),
      targeted(FOLLOW, {
        driverStatus: status([view("cloud", { isDefault: true })]),
        remoteWorkspace,
      })
    )
    expect(outcome).toMatchObject({
      kind: "placed",
      placement: { provider: "cloud", workspace: WORKSPACE },
      target: { kind: "remote", providerId: "cloud", reason: "default-provider" },
    })
    expect(remoteWorkspace).toHaveBeenLastCalledWith({
      root: "/repo",
      agentId: "agent-1",
      ownCopy: false,
    })

    // Two worktrees of one project must not share one remote clone.
    await prepareRunEnvironment(
      request({ executionRoot: "/worktrees/repo-2" }),
      targeted(FOLLOW, {
        driverStatus: status([view("cloud", { isDefault: true })]),
        remoteWorkspace,
      })
    )
    expect(remoteWorkspace).toHaveBeenLastCalledWith({
      root: "/worktrees/repo-2",
      agentId: "agent-1",
      ownCopy: true,
    })
  })

  it("does not send an image this Host built to a provider that cannot get it", async () => {
    const outcome = await prepareRunEnvironment(
      request(),
      targeted({ kind: "provider", providerId: "cloud" }, { driverStatus: status([view("cloud")]) })
    )
    if (outcome.kind !== "placed") throw new Error("unreachable")
    const spec = {
      ...outcome.placement.spec,
      image: { kind: "build" as const, buildKey: "b".repeat(64), imageId: DIGEST },
    }
    await expect(
      placeOnTarget(
        { ...outcome, placement: { ...outcome.placement, spec } },
        { kind: "sandbox", target: { kind: "provider", providerId: "cloud" }, required: true },
        request(),
        { driverStatus: status([view("cloud", { label: "Cloud" })]) }
      )
    ).resolves.toEqual({
      kind: "refused",
      code: "sandbox_image_not_remote",
      detail: { providerId: "cloud", provider: "Cloud" },
      notices: [],
    })
  })

  it("keeps auto local where the local driver attests the tier", async () => {
    const outcome = await prepareRunEnvironment(
      request(),
      targeted(FOLLOW, {
        driverStatus: status([view("local"), view("cloud", { isDefault: true })]),
      })
    )
    expect(outcome).toMatchObject({
      kind: "placed",
      target: { kind: "local", reason: "attests-tier" },
    })
    if (outcome.kind !== "placed") throw new Error("unreachable")
    expect(outcome.placement.provider).toBeUndefined()
  })

  // ADR-0269 C7: the catalog's size class prices the start against each
  // member's ledger, in the band the agent's person hold puts it in.
  it("moves auto off a local driver with no room for the start, unless a person's share covers it", async () => {
    const none = { cpuMillis: 0, memoryMib: 0, ephemeralStorageMib: 0, volumeMib: 0, instances: 0 }
    const ledger = (cpuMillis: number) => ({
      budget: {
        cpuMillis: 4000,
        memoryMib: null,
        ephemeralStorageMib: null,
        volumeMib: null,
        instances: null,
      },
      held: { ...none, cpuMillis },
      reserved: { ...none, cpuMillis: 1000 },
      waitingPerson: 0,
      waitingDerived: 0,
    })
    const providers = status([
      view("local", { capacity: ledger(2500) }),
      view("cloud", { isDefault: true, capacity: ledger(0) }),
    ])

    await expect(
      prepareRunEnvironment(request(), targeted(FOLLOW, { driverStatus: providers }))
    ).resolves.toMatchObject({
      kind: "placed",
      placement: { provider: "cloud", workspace: WORKSPACE },
      target: { kind: "remote", providerId: "cloud", reason: "local-full" },
    })

    const release = holdPersonSpawn("agent-1")
    try {
      await expect(
        prepareRunEnvironment(request(), targeted(FOLLOW, { driverStatus: providers }))
      ).resolves.toMatchObject({
        kind: "placed",
        target: { kind: "local", reason: "attests-tier" },
      })
    } finally {
      release()
    }

    // A size class no catalog entry prices asks nothing: the choice stays as before.
    const unpriced = await prepareRunEnvironment(request(), targeted(FOLLOW))
    expect(unpriced.kind).toBe("placed")
    await expect(
      placeOnTarget(
        unpriced,
        { kind: "sandbox", target: { kind: "auto" }, required: false },
        request(),
        { driverStatus: providers }
      )
    ).resolves.toMatchObject({ kind: "placed", target: { kind: "local", reason: "attests-tier" } })
  })

  it("refuses a provider the Host does not have rather than run elsewhere", async () => {
    const outcome = await prepareRunEnvironment(
      request(),
      targeted(
        { kind: "provider", providerId: "gone" },
        { driverStatus: status([view("local"), view("cloud", { isDefault: true })]) }
      )
    )
    expect(outcome).toEqual({
      kind: "refused",
      code: "sandbox_provider_unknown",
      detail: { providerId: "gone", provider: "gone" },
      notices: [],
    })
  })

  it("falls back, or refuses when mandatory, when no provider can run the tier", async () => {
    const down = status([view("cloud", { isDefault: true, reachable: false, availableTiers: [] })])
    await expect(
      prepareRunEnvironment(request(), targeted(FOLLOW, { driverStatus: down }))
    ).resolves.toEqual({
      kind: "fallback",
      code: "sandbox_fallback_provider_unavailable",
      notices: [],
    })
    const outcome = await prepareRunEnvironment(
      request(),
      targeted(FOLLOW, { driverStatus: down }, "vm")
    )
    expect(outcome).toMatchObject({ kind: "refused", code: "sandbox_provider_unavailable" })
  })

  it("refuses a remote run of a checkout with no clonable remote", async () => {
    const outcome = await prepareRunEnvironment(
      request(),
      targeted(
        { kind: "provider", providerId: "cloud" },
        {
          driverStatus: status([view("cloud", { isDefault: true })]),
          remoteWorkspace: async () => ({
            ok: false,
            code: "sandbox_workspace_remote_required",
            detail: { reason: "no_remote" },
          }),
        }
      )
    )
    expect(outcome).toEqual({
      kind: "refused",
      code: "sandbox_workspace_remote_required",
      detail: { reason: "no_remote" },
      notices: [],
    })
  })

  it("does not guess when the driver status cannot be read", async () => {
    const unreadable = async () => {
      throw new Error("offline")
    }
    const auto = await prepareRunEnvironment(
      request(),
      targeted(FOLLOW, { driverStatus: unreadable })
    )
    expect(auto.kind === "placed" && auto.placement.provider).toBe(undefined)
    const named = await prepareRunEnvironment(
      request(),
      targeted({ kind: "provider", providerId: "cloud" }, { driverStatus: unreadable })
    )
    expect(named).toMatchObject({
      kind: "placed",
      placement: { provider: "cloud", workspace: WORKSPACE },
    })
  })

  it("refuses local-only work a remote target would take, with or without driver status", async () => {
    const unreadable = async () => {
      throw new Error("offline")
    }
    for (const driverStatus of [unreadable, undefined]) {
      const outcome = await prepareRunEnvironment(
        request({ requiresLocalDriver: true }),
        targeted({ kind: "provider", providerId: "cloud" }, driverStatus ? { driverStatus } : {})
      )
      expect(outcome).toMatchObject({
        kind: "refused",
        code: "sandbox_task_shell_remote_unsupported",
        detail: { providerId: "cloud" },
      })
    }
  })

  it("passes every unplaced outcome through untouched", async () => {
    const off = { kind: "off" } as const
    await expect(
      placeOnTarget(
        off,
        { kind: "sandbox", target: { kind: "auto" }, required: false },
        request(),
        {}
      )
    ).resolves.toBe(off)
  })
})

describe("applicableApproval", () => {
  const REPOSITORY = { remote: "github.com/acme/app", commitSha: "c".repeat(40) }
  const declared: EnvironmentDeclarationVerdict = {
    kind: "declared",
    digest: DECLARATION_DIGEST,
    notices: [],
    declaration: {
      file: "devcontainer",
      path: ".devcontainer.json",
      image: { registry: "ghcr.io", repository: "acme/dev", digest: DIGEST },
      containerEnv: {},
      lifecycleCommands: {},
      forwardPorts: [],
      egressDomains: [],
    },
  }

  function record(over: Record<string, unknown> = {}) {
    return {
      id: "apr1",
      projectId: "prj1",
      normalizedRemote: REPOSITORY.remote,
      path: ".devcontainer.json",
      declarationDigest: DECLARATION_DIGEST,
      resolvedImage: { registry: "ghcr.io", repository: "acme/dev", digest: DIGEST },
      runtimeFieldsDigest: "r".repeat(64),
      approverUserId: "usr_alice",
      via: "workspaceMaintainer" as const,
      approvedAt: 1,
      ...over,
    }
  }

  it("resolves build approvals from the authoritative record and preserves Feature runtime metadata", async () => {
    const buildDeclaration: EnvironmentDeclarationVerdict = {
      ...declared,
      declaration: {
        ...declared.declaration,
        image: undefined,
        build: { build: { dockerfile: "Dockerfile" } },
      },
    }
    const buildKey = "b".repeat(64)
    const built = {
      buildKey,
      imageId: DIGEST,
      projectId: "prj1",
      commitSha: REPOSITORY.commitSha,
      declarationPath: ".devcontainer.json",
      declarationDigest: DECLARATION_DIGEST,
      declarationBytesSha256: "d".repeat(64),
      sourceHash: "s",
      cliVersion: "0.80.0",
      platform: "linux/arm64",
      createdAt: 1,
      runtimeConfiguration: {
        containerEnv: { FEATURE: "yes" },
        postCreateCommands: ["feature", "project"],
      },
    }
    const from = sources({
      serverApprovals: async () => [record({ resolvedImage: undefined, buildKey })],
      buildRecord: async () => built,
    })
    const approval = await applicableApproval(
      request(),
      REPOSITORY,
      buildDeclaration,
      catalog(),
      from
    )
    expect(approval?.builtImage).toEqual({ kind: "build", buildKey, imageId: DIGEST })
    expect(approval?.runtimeDeclaration?.containerEnv).toEqual({ FEATURE: "yes" })
    expect(approval?.runtimeDeclaration?.lifecycleCommands.postCreate).toMatchObject({
      kind: "sequence",
    })
    for (const changed of [
      { projectId: "other" },
      { commitSha: "e".repeat(40) },
      { declarationDigest: "f".repeat(64) },
      { runtimeConfiguration: { privileged: true } },
    ]) {
      expect(
        await applicableApproval(request(), REPOSITORY, buildDeclaration, catalog(), {
          ...from,
          buildRecord: async () => ({ ...built, ...changed }),
        })
      ).toBeUndefined()
    }
  })

  it("prefers the Host ledger, which is the authority admission checks", async () => {
    const approval = await applicableApproval(
      request(),
      REPOSITORY,
      declared,
      catalog(),
      sources({ serverApprovals: async () => [record()] })
    )

    expect(approval?.ref).toBe("apr1")
  })

  it("ignores a revoked record and one for another digest or repository", async () => {
    for (const over of [
      { revokedAt: 5 },
      { declarationDigest: "e".repeat(64) },
      { normalizedRemote: "github.com/acme/other" },
    ]) {
      expect(
        await applicableApproval(
          request(),
          REPOSITORY,
          declared,
          catalog(),
          sources({ serverApprovals: async () => [record(over)] })
        )
      ).toBeUndefined()
    }
  })

  it("accepts the device approval on a single-tenant host", async () => {
    const approval = await applicableApproval(
      request(),
      REPOSITORY,
      declared,
      catalog({ multiTenant: false }),
      sources({
        deviceApproval: async () => ({
          declarationDigest: DECLARATION_DIGEST,
          file: "devcontainer",
          path: ".devcontainer.json",
          resolvedImage: { registry: "ghcr.io", repository: "acme/dev", digest: DIGEST },
          approvedAt: 1,
        }),
      })
    )

    // The ref format is `deviceApprovalRef`'s, which hashes a key that is
    // too long for the Host's byte limit — not a second spelling of it here.
    expect(approval?.ref).toBe("device:/repo")
  })

  // A row for a declaration that has since changed is handed on, not
  // dropped: the resolver compares it and says "changed since you approved
  // it", which is what the person needs to hear.
  it("passes a stale device approval to the resolver to judge", async () => {
    const approval = await applicableApproval(
      request(),
      REPOSITORY,
      declared,
      catalog({ multiTenant: false }),
      sources({
        deviceApproval: async () => ({
          declarationDigest: "e".repeat(64),
          file: "devcontainer",
          path: ".devcontainer.json",
          resolvedImage: { registry: "ghcr.io", repository: "acme/dev", digest: DIGEST },
          approvedAt: 1,
        }),
      })
    )

    expect(approval?.declarationDigest).toBe("e".repeat(64))
  })

  // On a Host several tenants share, one tenant's device saying "I approve
  // this image" would be a grant nobody with authority over the workspace
  // ever made.
  it("refuses a device approval on a multi-tenant host", async () => {
    expect(
      await applicableApproval(
        request(),
        REPOSITORY,
        declared,
        catalog({ multiTenant: true }),
        sources({
          deviceApproval: async () => ({
            declarationDigest: DECLARATION_DIGEST,
            file: "devcontainer",
            path: ".devcontainer.json",
            resolvedImage: { registry: "ghcr.io", repository: "acme/dev", digest: DIGEST },
            approvedAt: 1,
          }),
        })
      )
    ).toBeUndefined()
  })

  it("has nothing to approve when the repository declares nothing", async () => {
    expect(
      await applicableApproval(request(), REPOSITORY, { kind: "absent" }, catalog(), sources())
    ).toBeUndefined()
  })

  // A ledger read that fails must not fail the run: an approval that cannot be
  // read is an approval that does not apply, which the resolver already has a
  // verdict for.
  it("treats an unreadable ledger as no approval rather than an error", async () => {
    await expect(
      applicableApproval(
        request(),
        REPOSITORY,
        declared,
        catalog(),
        sources({
          serverApprovals: async () => {
            throw new Error("host down")
          },
        })
      )
    ).resolves.toBeUndefined()
  })
})

describe("placeAgentRun", () => {
  it("propagates declaration read failures and clears a previous placement", async () => {
    await placeAgentRun(request(), sources())
    const failure = new Error("workspace read permission denied")
    await expect(
      placeAgentRun(
        request(),
        sources({
          declarationFiles: async () => {
            throw failure
          },
        })
      )
    ).rejects.toBe(failure)
    expect(spawnPlacementFor("agent-1")).toBeUndefined()
    expect(runEnvironmentOutcome("agent-1")).toBeUndefined()
  })

  it("does not request declaration files from a disabled pool", async () => {
    const declarationFiles = jest.fn(async () => {
      throw new Error("pool disabled")
    })
    await expect(
      prepareRunEnvironment(
        request(),
        sources({
          catalog: async () => catalog({ poolEnabled: false }),
          declarationFiles,
        })
      )
    ).resolves.toMatchObject({ kind: "fallback", code: "sandbox_fallback_pool_disabled" })
    expect(declarationFiles).not.toHaveBeenCalled()
  })

  it("does not publish an older preparation over a newer outcome", async () => {
    let finish!: (value: EnvironmentCatalogView) => void
    const pendingCatalog = new Promise<EnvironmentCatalogView>((resolve) => {
      finish = resolve
    })
    const old = placeAgentRun(request(), sources({ catalog: () => pendingCatalog }))
    const rejected = expect(old).rejects.toMatchObject({ name: "AbortError" })
    const latest = await placeAgentRun(request(), sources({ host: async () => DESKTOP }))
    finish(catalog())
    await rejected
    expect(runEnvironmentOutcome("agent-1")).toBe(latest)
    expect(spawnPlacementFor("agent-1")).toBeUndefined()
  })

  it("publishes nothing resolved for a Host that was switched away from", async () => {
    let finish!: (status: DriverStatus) => void
    const asked = new Promise<void>((started) => {
      setActiveRemoteTransport(remoteHost())
      void placeAgentRun(
        request(),
        sources({
          driverStatus: () => {
            started()
            return new Promise<DriverStatus>((resolve) => {
              finish = resolve
            })
          },
        })
      ).then(
        (outcome) => settled.push(outcome),
        (cause: unknown) => settled.push(cause)
      )
    })
    const settled: unknown[] = []
    await asked
    setActiveRemoteTransport(remoteHost())
    finish({ driver: "docker", reachable: true } as DriverStatus)
    await until(() => settled.length === 1)
    expect(settled[0]).toMatchObject({ name: "AbortError" })
    expect(runEnvironmentOutcome("agent-1")).toBeUndefined()
    expect(spawnPlacementFor("agent-1", "/repo")).toBeUndefined()
  })

  it("keeps what each directory's run was given, whichever resolves last", async () => {
    const host = sources({ selection: async () => runtime({ target: { kind: "process" } }) })
    const [inA, inB] = await Promise.all([
      placeAgentRun(request({ executionRoot: "/wt/a" }), host),
      placeAgentRun(request({ executionRoot: "/wt/b" }), sources()),
    ])
    expect(inA.kind).toBe("off")
    expect(inB.kind).toBe("placed")
    expect(spawnPlacementFor("agent-1", "/wt/a")).toBeUndefined()
    expect(spawnPlacementFor("agent-1", "/wt/b")).toBeDefined()
    expect(runEnvironmentOutcome("agent-1", "/wt/a")).toBe(inA)
    expect(runEnvironmentOutcome("agent-1", "/wt/b")).toBe(inB)

    withSpawnPlacement({ config: { id: "agent-1", cwd: "/wt/a" } })
    withSpawnPlacement({ config: { id: "agent-1", cwd: "/wt/b" } })
    expect(agentNeedsRespawn("agent-1", inA, "/wt/a")).toBe(false)
    expect(agentNeedsRespawn("agent-1", inB, "/wt/b")).toBe(false)
    expect(agentNeedsRespawn("agent-1", inB, "/wt/a")).toBe(true)
  })

  it("keeps the decision for the directory the agent works in", async () => {
    await placeAgentRun(request({ workingDirectory: "/repo/packages/app" }), sources())
    recordHostRun("agent-1", "/elsewhere")
    expect(spawnPlacementFor("agent-1", "/repo/packages/app")).toBeDefined()
    expect(spawnPlacementFor("agent-1", "/elsewhere")).toBeUndefined()
  })

  it("keeps a newer placement when an older preparation fails", async () => {
    let fail!: (cause: Error) => void
    const pendingCatalog = new Promise<EnvironmentCatalogView>((_resolve, reject) => {
      fail = reject
    })
    const pending = placeAgentRun(
      request(),
      sources({
        declarationFiles: async () => {
          await pendingCatalog
          return { files: [], searched: [] }
        },
      })
    )
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" })
    const latest = await placeAgentRun(request(), sources())
    fail(new Error("old transport closed"))
    await rejected
    expect(runEnvironmentOutcome("agent-1")).toBe(latest)
    expect(spawnPlacementFor("agent-1")).toBeDefined()
  })

  it("parks the placement for the spawn and records the outcome", async () => {
    const outcome = await placeAgentRun(request(), sources())

    expect(outcome.kind).toBe("placed")
    expect(pendingSpawnPlacementIds()).toEqual(["agent-1"])
    expect(runEnvironmentOutcome("agent-1")).toBe(outcome)
  })

  // A stale placement from an earlier resolution would authorize a run whose
  // own resolution refused — the approval it rested on may have been revoked
  // in between.
  it("clears a stale placement when this resolution does not place", async () => {
    registerSpawnPlacement("agent-1", {
      kind: "container",
      spec: {} as never,
      isolationMandatory: false,
    } as SandboxPlacement)

    const outcome = await placeAgentRun(
      request(),
      sources({
        selection: async () => runtime({ source: { kind: "catalog", catalogEntryId: "gone" } }),
      })
    )

    expect(outcome.kind).toBe("refused")
    expect(spawnPlacementFor("agent-1")).toBeUndefined()
    expect(runEnvironmentOutcome("agent-1")).toBe(outcome)
  })

  it("records off as an outcome too, so a surface can say nothing was asked for", async () => {
    await placeAgentRun(request(), sources({ host: async () => DESKTOP }))
    expect(runEnvironmentOutcome("agent-1")).toEqual({ kind: "off" })
    expect(pendingSpawnPlacementIds()).toEqual([])
  })
})

describe("the outcome record", () => {
  it("notifies subscribers and stops after unsubscribe", () => {
    const seen: string[] = []
    const stop = onRunEnvironmentOutcome((agentId) => seen.push(agentId))
    recordRunEnvironmentOutcome("a1", { kind: "off" })
    stop()
    recordRunEnvironmentOutcome("a2", { kind: "off" })
    expect(seen).toEqual(["a1"])
  })

  it("drops what the previous Host answered, and says so", () => {
    recordRunEnvironmentOutcome("a1", { kind: "off" }, "/repo")
    const seen: string[] = []
    const stop = onRunEnvironmentOutcome((agentId) => seen.push(agentId))
    setActiveRemoteTransport(remoteHost())
    stop()
    expect(seen).toEqual(["a1"])
    expect(runEnvironmentOutcome("a1")).toBeUndefined()
    expect(runEnvironmentOutcome("a1", "/repo")).toBeUndefined()
  })
})

describe("assertRunEnvironmentPlaced", () => {
  // `off` and `fallback` are both "run on the existing path", and `placed`
  // has its placement parked. Only a refusal stops the connect.
  it("lets every outcome but a refusal through", async () => {
    for (const outcome of [
      undefined,
      { kind: "off" as const },
      {
        kind: "fallback" as const,
        code: "sandbox_fallback_pool_disabled" as const,
        notices: [],
      },
    ]) {
      __resetRunEnvironmentForTests()
      if (outcome) recordRunEnvironmentOutcome("agent-1", outcome)
      await expect(assertRunEnvironmentPlaced("agent-1")).resolves.toBeUndefined()
    }
  })

  it("holds a refusal against the directory it was given for", async () => {
    recordRunEnvironmentOutcome(
      "agent-1",
      { kind: "refused", code: "gpu_not_supported", notices: [] },
      "/a"
    )
    await expect(assertRunEnvironmentPlaced("agent-1", "/b")).resolves.toBeUndefined()
    await expect(assertRunEnvironmentPlaced("agent-1", "/a")).rejects.toMatchObject({
      code: "gpu_not_supported",
    })
  })

  it("throws a typed, localized refusal carrying the code and its detail", async () => {
    recordRunEnvironmentOutcome("agent-1", {
      kind: "refused",
      code: "catalog_entry_unavailable",
      detail: { catalogEntryId: "gone" },
      notices: [],
    })

    await expect(assertRunEnvironmentPlaced("agent-1")).rejects.toMatchObject({
      name: "RunEnvironmentRefusedError",
      code: "catalog_entry_unavailable",
      detail: { catalogEntryId: "gone" },
    })
  })

  // A bundle that cannot be loaded must not turn a refusal into a TypeError:
  // the manager would retry that and report a connection problem instead of a
  // decision about this project.
  it("still refuses, naming the code, when the message cannot be worded", async () => {
    translate.mockRejectedValueOnce(new Error("no bundle"))
    recordRunEnvironmentOutcome("agent-1", {
      kind: "refused",
      code: "gpu_not_supported",
      notices: [],
    })

    const error = await assertRunEnvironmentPlaced("agent-1").catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RunEnvironmentRefusedError)
    expect((error as Error).message).toBe("gpu_not_supported")
  })
})

describe("agentNeedsRespawn", () => {
  function placed(digest: string) {
    return {
      kind: "placed" as const,
      placement: {
        kind: "container" as const,
        spec: { specDigest: digest } as never,
        isolationMandatory: false,
      },
      notices: [],
    }
  }

  it("does not restart a process started where the run belongs", () => {
    registerSpawnPlacement("agent-1", placed("d1").placement)
    withSpawnPlacement({ config: { id: "agent-1" } })
    expect(agentNeedsRespawn("agent-1", placed("d1"))).toBe(false)
  })

  // The project changed image while the agent kept running.
  it("restarts a process started in a different environment", () => {
    registerSpawnPlacement("agent-1", placed("d1").placement)
    withSpawnPlacement({ config: { id: "agent-1" } })
    expect(agentNeedsRespawn("agent-1", placed("d2"))).toBe(true)
  })

  // Same spec, another driver (ADR-0221): the project moved to a provider.
  it("restarts a process placed on another sandbox provider", () => {
    registerSpawnPlacement("agent-1", placed("d1").placement)
    withSpawnPlacement({ config: { id: "agent-1" } })
    const remote = placed("d1")
    expect(
      agentNeedsRespawn("agent-1", {
        ...remote,
        placement: { ...remote.placement, provider: "cloud" },
      })
    ).toBe(true)
  })

  // The project turned the environment on while its agent ran on the host.
  it("restarts a host process once the run is placed", () => {
    expect(agentNeedsRespawn("agent-1", placed("d1"))).toBe(true)
  })

  // And back: a sandboxed agent whose project opted out.
  it("restarts a sandboxed process once the run is not placed", () => {
    registerSpawnPlacement("agent-1", placed("d1").placement)
    withSpawnPlacement({ config: { id: "agent-1" } })
    expect(agentNeedsRespawn("agent-1", { kind: "off" })).toBe(true)
  })

  it("leaves a host process alone for a run that stays on the host", () => {
    expect(agentNeedsRespawn("agent-1", { kind: "off" })).toBe(false)
    expect(
      agentNeedsRespawn("agent-1", {
        kind: "fallback",
        code: "sandbox_fallback_pool_disabled",
        notices: [],
      })
    ).toBe(false)
  })
})

describe("a repository's own declaration", () => {
  const REMOTE = "github.com/acme/app"
  const COMMIT = "c".repeat(40)
  const PYTHON = ".devcontainer/python/devcontainer.json"
  const RUST = ".devcontainer/rust/devcontainer.json"
  const checkout = (contents: Record<string, unknown>) => ({
    declarationFiles: async () => ({
      files: Object.entries(contents).map(([relativePath, content]) => ({
        path: `/repo/${relativePath}`,
        relativePath,
        file: "devcontainer",
        contents: JSON.stringify(content),
        bytesSha256: "b".repeat(64),
      })),
      searched: [],
      repository: { remote: REMOTE, commitSha: COMMIT },
    }),
  })
  const naming = (path: string) => ({
    selection: async () =>
      runtime({ target: { kind: "auto" }, source: { kind: "devcontainer", path } }),
  })
  async function approvalOf(path: string, content: unknown, over: Partial<ApprovalRecord> = {}) {
    const parsed = parseDevcontainer(JSON.stringify(content), path)
    if (!parsed.ok) throw new Error("fixture does not parse")
    return {
      id: `approval:${path}`,
      projectId: "prj1",
      normalizedRemote: REMOTE,
      path,
      declarationDigest: await environmentDeclarationDigest(parsed.declaration),
      runtimeFieldsDigest: "r".repeat(64),
      approverUserId: "usr_alice",
      via: "workspaceMaintainer" as const,
      approvedAt: 1,
      ...over,
    }
  }

  it("runs each environment in the Dev Container it names, on that file's own approval", async () => {
    const image = { image: "ghcr.io/acme/dev:1" }
    const approved = await approvalOf(PYTHON, image, {
      resolvedImage: { registry: "ghcr.io", repository: "acme/dev", digest: DIGEST },
    })
    // The two files say the same; only the approved one may run.
    const from = { ...checkout({ [PYTHON]: image, [RUST]: image }) }
    const run = (path: string, approvals: ApprovalRecord[]) =>
      prepareRunEnvironment(
        request(),
        sources({ ...from, ...naming(path), serverApprovals: async () => approvals })
      )
    await expect(run(PYTHON, [approved])).resolves.toMatchObject({
      kind: "placed",
      placement: { spec: { source: { path: PYTHON, approvalRef: approved.id } } },
    })
    await expect(run(RUST, [approved])).resolves.toMatchObject({
      kind: "refused",
      code: "environment_approval_pending",
      detail: { path: RUST },
    })
  })

  it("starts nothing without a checkout to find the named file in", async () => {
    await expect(
      prepareRunEnvironment(request({ executionRoot: undefined }), sources(naming(PYTHON)))
    ).resolves.toMatchObject({
      kind: "refused",
      code: "environment_declaration_missing",
      detail: { path: PYTHON },
    })
  })

  it("finds the commit of an approved build by itself", async () => {
    const content = { build: { dockerfile: "Dockerfile" } }
    const buildKey = "e".repeat(64)
    const approved = await approvalOf(PYTHON, content, { buildKey })
    const outcome = await prepareRunEnvironment(
      request(),
      sources({
        ...checkout({ [PYTHON]: content }),
        ...naming(PYTHON),
        serverApprovals: async () => [approved],
        buildRecord: async () => ({
          buildKey,
          imageId: DIGEST,
          projectId: "prj1",
          commitSha: COMMIT,
          declarationPath: PYTHON,
          declarationDigest: approved.declarationDigest,
          declarationBytesSha256: "b".repeat(64),
          sourceHash: "s",
          cliVersion: "0.80.0",
          platform: "linux/arm64",
          createdAt: 1,
          runtimeConfiguration: { containerEnv: { FEATURE: "yes" } },
        }),
      })
    )
    expect(outcome).toMatchObject({
      kind: "placed",
      placement: { spec: { image: { kind: "build", buildKey }, containerEnv: { FEATURE: "yes" } } },
    })
  })

  it("runs a file only under the approval of its own repository", async () => {
    const content = { image: "ghcr.io/acme/dev:1" }
    const resolvedImage = { registry: "ghcr.io", repository: "acme/dev", digest: DIGEST }
    const run = async (over: Partial<ApprovalRecord>) =>
      prepareRunEnvironment(
        request({ executionRoot: "/repo", surface: "unattended" }),
        sources({
          ...naming(PYTHON),
          ...checkout({ [PYTHON]: content }),
          serverApprovals: async () => [
            await approvalOf(PYTHON, content, { resolvedImage, ...over }),
          ],
        })
      )
    // The Host's own spelling of the remote is what its admission compares.
    expect(await run({})).toMatchObject({
      kind: "placed",
      placement: { spec: { source: { remote: REMOTE, commitSha: COMMIT } } },
    })
    for (const normalizedRemote of ["", "github.com/acme/other"])
      expect(await run({ normalizedRemote })).toMatchObject({
        kind: "refused",
        code: "environment_approval_pending",
      })
  })

  it("says what a folder lacks before it asks for an approval", async () => {
    const files = checkout({ [PYTHON]: { image: "ghcr.io/acme/dev:1" } })
    const outcome = await prepareRunEnvironment(
      request({ executionRoot: "/repo" }),
      sources({
        ...naming(PYTHON),
        declarationFiles: async () => ({
          ...(await files.declarationFiles()),
          repository: undefined,
        }),
      })
    )
    expect(outcome).toMatchObject({
      kind: "refused",
      code: "environment_declaration_unversioned",
    })
  })
})
