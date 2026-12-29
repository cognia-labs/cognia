import {
  FOLLOWS_HOST,
  type RunHost,
  type RunPlaceInput,
} from "@/lib/project-environment/runtime-selection"
import { EnvironmentUnavailableError } from "@/lib/project-environment/environment-choice"
import type { DriverStatus } from "@/lib/project-environment/environment-client"
import type { RunTarget } from "@cognia/plugin-contract/types/project-environment"
import type { EnvironmentCatalogView } from "@/types/sandbox/environment-catalog"
import type { SandboxProviderView } from "@/types/sandbox/remote-sandboxes"

import { placeAgentRun, prepareRunEnvironment, type RunEnvironmentSources } from "./run-environment"
import { forecastRun, type EnvironmentForecast } from "./run-forecast"
import { spawnOriginFor } from "./spawn-placement-registry"

const DIGEST = `sha256:${"a".repeat(64)}`
const DESKTOP: RunHost = { alwaysOn: false, multiTenant: false }
const SERVER: RunHost = { alwaysOn: true, multiTenant: false }
const SHARED: RunHost = { alwaysOn: true, multiTenant: true }
const WORKSPACE = { remoteUrl: "https://git.example/app.git", baseRef: "main", branch: "cognia/a" }

const CATALOG: EnvironmentCatalogView = {
  poolEnabled: true,
  multiTenant: false,
  floor: "container",
  defaultEntryId: "node",
  entries: [
    {
      id: "node",
      scope: "baseline",
      label: "Node 22",
      image: { registry: "ghcr.io", repository: "acme/node", digest: DIGEST },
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
      cpuMillis: 1,
      memoryMib: 1,
      ephemeralStorageMib: 1,
      volumeMib: 1,
    },
  ],
  egressPresets: [],
  bundle: { current: { digest: DIGEST, releaseTag: "v1" }, retained: [] },
}

const driver = (id: string, over: Partial<SandboxProviderView> = {}): SandboxProviderView => ({
  id,
  driver: id === "local" ? "docker" : "e2b",
  remote: id !== "local",
  isDefault: false,
  reachable: true,
  availableTiers: ["container"],
  ...over,
})

function sources(over: Partial<RunEnvironmentSources> = {}): RunEnvironmentSources {
  return {
    selection: async () => ({ runtime: undefined, policy: undefined }),
    host: async () => SERVER,
    catalog: async () => CATALOG,
    declarationFiles: async () => ({ files: [], searched: [] }),
    workspaceConfig: async () => ({ kind: "absent" }),
    restricted: async () => false,
    serverApprovals: async () => [],
    deviceApproval: async () => undefined,
    driverStatus: async () =>
      ({
        driver: "docker",
        deploymentId: "d",
        instanceId: "i",
        multiTenant: false,
        isolationFloor: "container",
        availableTiers: ["container"],
        reachable: true,
        bundles: [],
        providers: [driver("local"), driver("cloud", { label: "Cloud", isDefault: true })],
      }) satisfies DriverStatus,
    remoteWorkspace: async () => ({ ok: true, source: WORKSPACE }),
    ...over,
  }
}

const request = {
  projectId: "p",
  project: { roots: [{ id: "r", path: "/repo", isPrimary: true }] },
  executionRoot: "/repo",
}
const at = (target: RunTarget): RunPlaceInput => ({ runtime: { ...FOLLOWS_HOST, target } })
const placeOf = (forecast: EnvironmentForecast, kind: string) =>
  forecast.places?.find(({ target }) => target.kind === kind)?.forecast

const box = {
  kind: "placed",
  target: { kind: "local", reason: "attests-tier" },
  tier: "container",
  image: "Node 22",
  imageFrom: "deployment-default",
  size: "Small",
  network: "allowlist",
  specDigest: expect.any(String),
  notices: [],
}

it("says for each Host where the stored settings lead", async () => {
  await expect(forecastRun(request, sources({ host: async () => DESKTOP }))).resolves.toEqual({
    host: DESKTOP,
    next: { kind: "off" },
  })
  await expect(forecastRun(request, sources())).resolves.toEqual({
    host: SERVER,
    next: box,
    tools: box,
  })
  await expect(
    forecastRun(
      request,
      sources({ host: async () => SHARED, selection: async () => at({ kind: "process" }) })
    )
  ).resolves.toMatchObject({
    next: { kind: "refused", code: "org_host_process_forbidden" },
    tools: { kind: "refused", code: "org_host_process_forbidden" },
  })
})

it("answers for every place with the settings being edited, not the stored ones", async () => {
  const selection = jest.fn(async () => at({ kind: "local" }))
  const forecast = await forecastRun(
    { ...request, draft: { runtime: { ...FOLLOWS_HOST, isolationMinimum: "container" } } },
    sources({ host: async () => DESKTOP, selection })
  )
  expect(selection).not.toHaveBeenCalled()
  expect(forecast.next).toEqual(box)
  expect(forecast.places?.map(({ target }) => target)).toEqual([
    { kind: "follow" },
    { kind: "auto" },
    { kind: "local" },
    { kind: "provider", providerId: "cloud" },
    { kind: "process" },
  ])
  expect(placeOf(forecast, "provider")).toMatchObject({
    target: { kind: "remote", providerId: "cloud", reason: "requested" },
    provider: "Cloud",
  })
  expect(placeOf(forecast, "process")).toMatchObject({ code: "host_process_isolation_conflict" })
})

it("keeps the provider being edited in the list when the Host no longer has it", async () => {
  const forecast = await forecastRun(
    { ...request, draft: at({ kind: "provider", providerId: "gone" }) },
    sources()
  )
  expect(forecast.places?.map(({ target }) => target)).toContainEqual({
    kind: "provider",
    providerId: "gone",
  })
  expect(forecast.next).toMatchObject({ kind: "refused", code: "sandbox_provider_unknown" })
})

it("tells the built-in agent's commands apart from a run on a remote provider", async () => {
  const forecast = await forecastRun(
    { ...request, draft: at({ kind: "provider", providerId: "cloud" }) },
    sources()
  )
  expect(forecast.next).toMatchObject({ kind: "placed", provider: "Cloud" })
  expect(forecast.tools).toMatchObject({ code: "sandbox_task_shell_remote_unsupported" })
  // They are processes of the Host where the project's work is.
  await expect(
    forecastRun({ ...request, draft: at({ kind: "process" }) }, sources())
  ).resolves.toMatchObject({ tools: { kind: "off" } })
})

it("names a run nobody watches only when it ends differently", async () => {
  const declared = sources({
    declarationFiles: async () => ({
      files: [
        {
          path: "/repo/.devcontainer.json",
          relativePath: ".devcontainer.json",
          file: "devcontainer",
          contents: JSON.stringify({ image: "ghcr.io/acme/dev:1" }),
          bytesSha256: "d".repeat(64),
        },
      ],
      searched: [],
    }),
    repositoryCoordinates: async () => ({ remote: "r", commitSha: "a".repeat(40) }),
  })
  const forecast = await forecastRun(request, declared)
  expect(forecast.next).toMatchObject({
    kind: "placed",
    notices: [{ code: "environment_approval_pending" }],
  })
  expect(forecast.unattended).toMatchObject({
    kind: "refused",
    code: "environment_approval_pending",
  })
  expect(await forecastRun(request, sources())).not.toHaveProperty("unattended")
})

it("reports an environment that cannot be used, and a Host error, as the end of the run", async () => {
  const gone = sources({
    selection: async () => {
      throw new EnvironmentUnavailableError({
        kind: "unavailable",
        environmentId: "old",
        reason: "disabled",
        name: "Old",
      })
    },
  })
  await expect(forecastRun(request, gone)).resolves.toMatchObject({
    next: { code: "environment_unavailable", detail: { environment: "Old" } },
    tools: { code: "environment_unavailable" },
  })
  const broken = sources({
    declarationFiles: async () => {
      throw new Error("the folder is locked")
    },
  })
  await expect(forecastRun(request, broken)).resolves.toMatchObject({
    next: { kind: "failed", message: "the folder is locked" },
  })
})

it("works without a project: a process of the Host, unless an organization shares it", async () => {
  const none = { project: null, executionRoot: null }
  await expect(forecastRun(none, sources())).resolves.toEqual({
    host: SERVER,
    next: { kind: "off" },
  })
  await expect(forecastRun(none, sources({ host: async () => SHARED }))).resolves.toMatchObject({
    next: { code: "org_host_process_forbidden" },
  })
})

it("asks the Host once for each fact, and leaves nothing behind", async () => {
  const from = sources()
  const read = jest.fn(from.catalog)
  const status = jest.fn(from.driverStatus!)
  await forecastRun(
    { ...request, draft: at({ kind: "auto" }) },
    { ...from, catalog: read, driverStatus: status }
  )
  expect(read).toHaveBeenCalledTimes(1)
  expect(status).toHaveBeenCalledTimes(1)
  expect(spawnOriginFor("forecast")).toBe("derived")
})

// F01: the page describes the run, so both have to come to the same end.
it.each([DESKTOP, SERVER, SHARED])("agrees with the run itself on %j", async (host) => {
  for (const kind of ["follow", "auto", "local", "process"] as const) {
    const from = sources({ host: async () => host, selection: async () => at({ kind }) })
    const [forecast, prepared, placed] = await Promise.all([
      forecastRun(request, from),
      prepareRunEnvironment({ ...request, agentId: "a", surface: "interactive" }, from),
      placeAgentRun({ ...request, agentId: `run-${kind}`, surface: "interactive" }, from),
    ])
    const end = (outcome: { kind: string; code?: string; target?: unknown }) => [
      outcome.kind,
      outcome.code,
      outcome.target,
    ]
    expect(end(forecast.next)).toEqual(end(prepared))
    expect(end(forecast.next)).toEqual(end(placed))
  }
})
