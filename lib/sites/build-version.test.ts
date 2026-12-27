import {
  completeSiteOperation,
  createSiteEnvironmentRevision,
  createSiteProject,
  getSiteVersion,
  listSiteOperations,
  putSiteArtifact,
  startSiteOperation,
} from "@/lib/db/sites"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import type { GitCommit, GitStatus } from "@cognia/plugin-contract/types/git/index"
import type {
  SiteEnvironmentRevisionRow,
  SiteProjectRow,
} from "@cognia/plugin-contract/types/sites"
import { resolveSiteBuildSource } from "./build-source"
import { buildAndSaveSiteVersion, collectSiteBuildOutput } from "./build-version"
import type { SiteSourceFiles } from "./source-files"

const cleanStatus: GitStatus = {
  branch: "main",
  upstream: "origin/main",
  ahead: 0,
  behind: 0,
  staged: [],
  changes: [],
  merge: [],
  isRebasing: false,
  isMerging: false,
}

const manifest = JSON.stringify({
  schemaVersion: 1,
  build: {
    install: ["pnpm", "install", "--frozen-lockfile"],
    command: ["pnpm", "build"],
    entry: "dist/worker.js",
    assets: "dist/assets",
  },
  preview: { command: ["pnpm", "dev"], url: "http://localhost:3000" },
  cloudflare: {
    compatibilityDate: "2026-07-18",
    compatibilityFlags: ["nodejs_compat"],
    notFoundHandling: "single-page-application",
    bindings: [{ kind: "d1", name: "DB", resourceName: "docs-db", ownership: "managed" }],
  },
})

const site: SiteProjectRow = {
  id: "site_1",
  name: "Docs",
  projectId: "project_1",
  sourceRoot: "/repo",
  sourceSubpath: "apps/docs",
  executionTarget: { kind: "local" },
  provider: "cloudflare",
  providerConfig: { accountId: "account", workerName: "docs" },
  authoringPolicy: {
    ownerAccountId: "local-user",
    editorAccountIds: [] as string[],
    deployerAccountIds: [] as string[],
  },
  visitorPolicy: { mode: "private" },
  lifecycle: "active",
  executionTargetKey: "local",
  createdAt: 1,
  updatedAt: 1,
}

const environment: SiteEnvironmentRevisionRow = {
  id: "env_1",
  siteId: "site_1",
  sequence: 1,
  variables: { PUBLIC_ORIGIN: "https://example.com" },
  secretRefs: [],
  createdAt: 2,
}

/** A folder tree by path from the source root. `null` is a symlink. */
function sourceOf(tree: Record<string, string | null>): SiteSourceFiles {
  const bytes = (path: string) => new TextEncoder().encode(tree[path] ?? "")
  return {
    stat: async (path) => ({
      exists: path in tree,
      isDir: false,
      isSymlink: tree[path] === null,
      size: bytes(path).byteLength,
      mtimeMs: 1,
    }),
    readText: async (path) => tree[path] ?? "",
    readBytes: async (path) => bytes(path),
    list: async (folder) => {
      const inside = Object.keys(tree).filter((path) => path.startsWith(`${folder}/`))
      const names = new Set(inside.map((path) => path.slice(folder.length + 1).split("/")[0]))
      return [...names].map((name) => ({
        path: `${folder}/${name}`,
        isDir: !(`${folder}/${name}` in tree),
      }))
    },
    write: async () => undefined,
  }
}

const TREE = {
  "pnpm-lock.yaml": "lockfile",
  "apps/docs/.cognia/hosting.json": manifest,
  "apps/docs/dist/worker.js": "export default {}",
  "apps/docs/dist/assets/index.html": "<h1>Docs</h1>",
}

function dependencies(
  runBuild = jest.fn(async () => ({
    exitCode: 0,
    stdout: "ok",
    stderr: "",
    durationSeconds: 1,
    timedOut: false,
    outputTruncated: false,
  })),
  tree: Record<string, string | null> = TREE
) {
  let id = 0
  const openSource = jest.fn((_root: string) => sourceOf(tree))
  const startOperation = jest.fn(async (input: Parameters<typeof startSiteOperation>[0]) => ({
    operation: { id: input.id } as never,
    started: true,
  }))
  const putArtifact = jest.fn(async (input: Parameters<typeof putSiteArtifact>[0]) => ({
    ...input,
    size: input.bytes.byteLength,
    createdAt: input.now ?? 100,
  }))
  const completeVersion = jest.fn(
    async (input: { versionId: string; artifactDigest: string; now?: number }) => ({
      ...startOperation.mock.calls[0][0].version!,
      sequence: 1,
      createdAt: 100,
      status: "ready" as const,
      artifactDigest: input.artifactDigest,
      completedAt: input.now,
    })
  )
  return {
    now: () => 100 + id,
    newId: (prefix: string) => `${prefix}_${++id}`,
    leaseOwner: "window-1",
    openSource,
    resolveSource: ((site, manifest) =>
      resolveSiteBuildSource(site, manifest, {
        openSource,
        gitSnapshot: async () => ({
          root: "/repo",
          commit: { hash: "abc123" } as GitCommit,
          status: cleanStatus,
        }),
      })) as typeof resolveSiteBuildSource,
    runBuild,
    measureToolchain: jest.fn(async () => ({
      runtime: "node@24.3.0",
      packageManager: "pnpm@10.12.1",
    })),
    getSite: jest.fn(async () => site),
    getEnvironment: jest.fn(async () => environment),
    startOperation,
    putArtifact,
    completeVersion,
    completeOperation: jest.fn(async (input: { apply?: () => Promise<unknown> }) =>
      input.apply?.()
    ) as unknown as typeof completeSiteOperation,
    failOperation: jest.fn(async () => ({ id: "siteop_2" }) as never),
    appendPhaseEvent: jest.fn(async () => undefined as never),
    putBuildLog: jest.fn(async () => ({}) as never),
  }
}

it("runs install/build in confinement and saves a self-contained immutable version", async () => {
  const deps = dependencies()
  const version = await buildAndSaveSiteVersion(
    {
      siteId: "site_1",
      environmentRevisionId: "env_1",
      runtime: "node@24",
      packageManager: "pnpm@10",
      installNetworkHosts: ["registry.npmjs.org"],
    },
    deps
  )

  expect(version).toMatchObject({ status: "ready", source: { commitSha: "abc123", dirty: false } })
  expect(version.artifactDigest).toMatch(/^[0-9a-f]{64}$/)
  expect(deps.putArtifact).toHaveBeenCalledWith(
    expect.objectContaining({
      mediaType: "application/zip",
      fileCount: 2,
    })
  )
  expect(deps.runBuild).toHaveBeenNthCalledWith(
    1,
    expect.objectContaining({
      argv: ["pnpm", "install", "--frozen-lockfile"],
      networkHosts: ["registry.npmjs.org"],
    })
  )
  expect(deps.runBuild).toHaveBeenNthCalledWith(
    2,
    expect.objectContaining({ argv: ["pnpm", "build"], networkHosts: undefined })
  )
})

it("records the toolchain the sandbox measured beside the one that was asked for (F14)", async () => {
  const deps = dependencies()
  await buildAndSaveSiteVersion(
    {
      siteId: "site_1",
      environmentRevisionId: "env_1",
      runtime: "node@24",
      packageManager: "pnpm@10",
      installNetworkHosts: ["registry.npmjs.org"],
    },
    deps
  )

  expect(deps.measureToolchain).toHaveBeenCalledWith(
    {
      runtime: "node@24",
      packageManager: "pnpm@10",
      sandbox: {
        cwd: "/repo/apps/docs",
        writableRoots: ["/repo/apps/docs"],
        readableRoots: ["/repo"],
      },
      packageManagerNetworkHosts: ["registry.npmjs.org"],
    },
    deps.runBuild
  )
  expect(deps.startOperation.mock.calls[0][0].version?.build).toMatchObject({
    runtime: "node@24",
    packageManager: "pnpm@10",
    toolchain: { runtime: "node@24.3.0", packageManager: "pnpm@10.12.1" },
  })
})

it("drafts no version when the sandbox cannot provide the requested toolchain (F14)", async () => {
  const deps = dependencies()
  deps.measureToolchain.mockRejectedValueOnce(
    new Error("Build runtime node@24 was requested, but the build sandbox runs node 20.11.0")
  )
  await expect(
    buildAndSaveSiteVersion(
      {
        siteId: "site_1",
        environmentRevisionId: "env_1",
        runtime: "node@24",
        packageManager: "pnpm@10",
      },
      deps
    )
  ).rejects.toThrow("node 20.11.0")
  expect(deps.startOperation).not.toHaveBeenCalled()
  expect(deps.runBuild).not.toHaveBeenCalled()
})

it("fails the operation, which ends its draft, when the confined build fails", async () => {
  const runBuild = jest
    .fn()
    .mockResolvedValueOnce({
      exitCode: 0,
      stdout: "installed",
      stderr: "",
      durationSeconds: 1,
      timedOut: false,
      outputTruncated: false,
    })
    .mockResolvedValueOnce({
      exitCode: 1,
      stdout: "",
      stderr: "compile failed",
      durationSeconds: 1,
      timedOut: false,
      outputTruncated: false,
    })

  const deps = dependencies(runBuild)
  await expect(
    buildAndSaveSiteVersion(
      {
        siteId: "site_1",
        environmentRevisionId: "env_1",
        runtime: "node@24",
        packageManager: "pnpm@10",
      },
      deps
    )
  ).rejects.toThrow("compile failed")

  expect(deps.failOperation).toHaveBeenCalledWith(
    expect.objectContaining({ operationId: "siteop_2", message: "compile failed" })
  )
})

describe("collecting the build output", () => {
  const output = { entry: "worker.js", assets: "assets" }

  it("reads the entry and every asset, with paths from the Site's own folder", async () => {
    const files = await collectSiteBuildOutput(
      { sourceSubpath: "web" },
      output,
      sourceOf({
        "web/worker.js": "w",
        "web/assets/index.html": "i",
        "web/assets/js/app.js": "a",
        "web/other.txt": "o",
      })
    )
    expect(files.map((file) => file.path).sort()).toEqual([
      "assets/index.html",
      "assets/js/app.js",
      "worker.js",
    ])
  })

  it("refuses a symlink anywhere in it", async () => {
    const site = { sourceSubpath: "" }
    await expect(
      collectSiteBuildOutput(site, output, sourceOf({ "worker.js": "w", "assets/a/escape": null }))
    ).rejects.toThrow("cannot contain symlinks: assets/a/escape")
    await expect(
      collectSiteBuildOutput(site, output, sourceOf({ "worker.js": null, "assets/a": "a" }))
    ).rejects.toThrow("cannot contain symlinks: worker.js")
  })

  it("names an entry the build did not write", async () => {
    await expect(
      collectSiteBuildOutput({ sourceSubpath: "" }, output, sourceOf({ "assets/a": "a" }))
    ).rejects.toThrow("is missing the file worker.js")
  })
})

const INPUT = {
  siteId: "site_1",
  environmentRevisionId: "env_1",
  runtime: "node@24",
  packageManager: "pnpm@10",
  installNetworkHosts: ["registry.npmjs.org"],
}

it("drafts the version with its operation and settles both together", async () => {
  const deps = dependencies()
  await buildAndSaveSiteVersion(INPUT, deps)

  const started = deps.startOperation.mock.calls[0][0]
  expect(started).toMatchObject({
    type: "build",
    leaseOwner: "window-1",
    version: { id: "siteversion_1", siteId: "site_1", environmentRevisionId: "env_1" },
  })
  expect(started.version?.source.lockfilePath).toBe("pnpm-lock.yaml")
  expect(deps.completeVersion).toHaveBeenCalledTimes(1)
  expect(deps.failOperation).not.toHaveBeenCalled()
})

it("records which database a variable is bound to and what a missing path answers", async () => {
  const deps = dependencies()
  const version = await buildAndSaveSiteVersion(INPUT, deps)
  expect(version.build.bindings).toEqual([
    { kind: "d1", name: "DB", resourceName: "docs-db", resourceId: undefined },
  ])
  expect(version.build.notFoundHandling).toBe("single-page-application")
})

it("fails a build whose Worker still imports a neighbouring file", async () => {
  const deps = dependencies(undefined, {
    ...TREE,
    "apps/docs/dist/worker.js": 'import "./chunk.js"; export default {}',
  })
  await expect(buildAndSaveSiteVersion(INPUT, deps)).rejects.toThrow("still imports ./chunk.js")

  expect(deps.putArtifact).not.toHaveBeenCalled()
  expect(deps.completeVersion).not.toHaveBeenCalled()
  expect(deps.failOperation).toHaveBeenCalledWith(
    expect.objectContaining({ message: expect.stringContaining("./chunk.js") })
  )
  expect(deps.appendPhaseEvent).toHaveBeenLastCalledWith(
    expect.objectContaining({ phase: "package", outcome: "failed" })
  )
})

it("announces every phase and stores what each one printed", async () => {
  // A multi-minute build used to show a spinner and nothing else:
  // `appendOperationEvent` fired only on lifecycle transitions, and the whole
  // stdout/stderr of a successful build was discarded.
  const deps = dependencies()
  await buildAndSaveSiteVersion(INPUT, deps)

  const phases = (deps.appendPhaseEvent as jest.Mock).mock.calls.map(
    ([call]) => `${call.phase}:${call.outcome}`
  )
  expect(phases).toEqual([
    "install:started",
    "install:succeeded",
    "build:started",
    "build:succeeded",
    "package:started",
    "package:succeeded",
  ])

  const logged = (deps.putBuildLog as jest.Mock).mock.calls.map(([row]) => row.phase)
  // `package` spawns no process, so it produces events but no log row.
  expect(logged).toEqual(["install", "build"])
  expect((deps.putBuildLog as jest.Mock).mock.calls[0][0]).toMatchObject({
    versionId: "siteversion_1",
    siteId: "site_1",
    exitCode: 0,
  })
})

it("stores the failing phase's output before it throws", async () => {
  // The output is the only thing that explains a broken build, and it used to
  // be reduced to a single Error message.
  const deps = dependencies()
  deps.runBuild = jest.fn(async () => ({
    exitCode: 1,
    stdout: "compiling…",
    stderr: "TS2304: Cannot find name 'foo'",
    durationSeconds: 3,
    timedOut: false,
    outputTruncated: false,
  })) as never

  await expect(buildAndSaveSiteVersion(INPUT, deps)).rejects.toThrow(/TS2304/)

  const rows = (deps.putBuildLog as jest.Mock).mock.calls.map(([row]) => row)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ phase: "install", exitCode: 1 })
  expect(rows[0].stderr).toContain("TS2304")

  const phases = (deps.appendPhaseEvent as jest.Mock).mock.calls.map(
    ([call]) => `${call.phase}:${call.outcome}`
  )
  expect(phases).toEqual(["install:started", "install:failed"])
})

it("records a cancelled build and skips the next phase", async () => {
  const controller = new AbortController()
  const deps = dependencies()
  jest.mocked(deps.runBuild).mockImplementationOnce(async () => {
    controller.abort()
    return {
      exitCode: 0,
      stdout: "",
      stderr: "",
      durationSeconds: 1,
      timedOut: false,
      outputTruncated: false,
    }
  })
  await expect(
    buildAndSaveSiteVersion(
      {
        siteId: "site_1",
        environmentRevisionId: "env_1",
        runtime: "node@24",
        packageManager: "pnpm@10",
        signal: controller.signal,
      },
      deps
    )
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(deps.runBuild).toHaveBeenCalledTimes(1)
  expect(deps.failOperation).toHaveBeenCalled()
})

// The stand-ins above once hid that the data layer had dropped what they stood for.
describe("against the real data layer", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(dbFixture.initialize)
  afterAll(dbFixture.dispose)
  beforeEach(async () => {
    await dbFixture.restore()
    await createSiteProject({ ...site, now: 1 })
    await createSiteEnvironmentRevision({ ...environment, now: 2 })
  })

  function build(tree: Record<string, string | null> = TREE) {
    const { openSource, resolveSource, runBuild, measureToolchain } = dependencies(undefined, tree)
    return buildAndSaveSiteVersion(INPUT, {
      openSource,
      resolveSource,
      runBuild,
      measureToolchain,
    })
  }

  it("saves a ready version and closes its operation", async () => {
    const version = await build()
    expect(await getSiteVersion(version.id)).toMatchObject({
      status: "ready",
      artifactFileCount: 2,
      artifactDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    expect(await listSiteOperations(site.id)).toEqual([
      expect.objectContaining({ type: "build", status: "succeeded", versionId: version.id }),
    ])
  })

  it("leaves no version building when the output is unusable", async () => {
    await expect(
      build({ ...TREE, "apps/docs/dist/worker.js": 'import "./chunk.js"' })
    ).rejects.toThrow("still imports ./chunk.js")

    const [operation] = await listSiteOperations(site.id)
    expect(operation).toMatchObject({ status: "failed" })
    expect(await getSiteVersion(operation.versionId!)).toMatchObject({
      status: "failed",
      failureMessage: expect.stringContaining("./chunk.js"),
    })
  })
})
