import {
  assertSiteMetadataDeletable,
  beginSiteProviderWrite,
  cancelSiteOperation,
  claimSiteResourceDeletion,
  createSiteDeployment,
  completeSiteOperation,
  completeSiteVersion,
  createSiteEnvironmentRevision,
  createSiteProject,
  createSiteVersionDraft,
  deleteSiteProjectMetadata,
  findRestorableSiteDeployment,
  forgetSiteClosedDomain,
  getSiteArtifact,
  getSiteDeployment,
  getSiteOperation,
  getSiteProject,
  getSiteResource,
  getSiteVersion,
  hasSiteArtifact,
  listInterruptedSiteOperations,
  listSharedSiteResources,
  listSiteDeployments,
  listSiteOperationEvents,
  listRecentSiteOperations,
  listSiteProjects,
  listSiteVersionsByIds,
  nextSiteLeaseExpiry,
  putSiteArtifact,
  recordSiteClosedEntries,
  recordSiteResource,
  recordSiteRestore,
  recordSiteTakedown,
  markSiteDeploymentActive,
  markSiteOperationForReconcile,
  failSiteOperation,
  markSiteDeploymentAccepted,
  setLiveSiteProductionUrl,
  setSiteDeploymentEntryVerification,
  setSiteLifecycle,
  startSiteOperation,
  sweepSiteArtifacts,
  takeOverSiteOperation,
  updateSiteProviderConfig,
  type StartSiteOperationInput,
} from "./sites"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
})
afterAll(dbFixture.dispose)

function siteInput() {
  return {
    id: "site_1",
    name: "Docs",
    projectId: "project_1",
    sourceRoot: "/workspace",
    sourceSubpath: "./apps/docs/",
    executionTarget: { kind: "local" },
    provider: "cloudflare",
    providerConfig: { workerName: "cognia-docs", accountId: "account_1" },
    authoringPolicy: {
      ownerAccountId: "owner_1",
      editorAccountIds: [] as string[],
      deployerAccountIds: [] as string[],
    },
    visitorPolicy: { mode: "private" },
    now: 100,
  } as const
}

async function makeSite() {
  return createSiteProject(siteInput())
}

const lease = { leaseOwner: "me", leaseMs: 1_000 }

function request(
  id: string,
  type: StartSiteOperationInput["type"] = "deploy",
  extra: Partial<StartSiteOperationInput> = {}
): StartSiteOperationInput {
  return {
    id,
    siteId: "site_1",
    type,
    executionTargetKey: "local",
    idempotencyKey: `${type}:${id}`,
    inputDigest: "digest",
    now: 100,
    ...lease,
    ...extra,
  }
}

const versionInput = {
  id: "version_1",
  siteId: "site_1",
  environmentRevisionId: "env_1",
  source: { commitSha: "abc", dirty: false, lockfileDigest: "a", inputDigest: "b" },
  build: {
    command: "pnpm build",
    runtime: "node@24",
    packageManager: "pnpm@10",
    compatibilityDate: "2026-07-18",
    compatibilityFlags: [],
    routes: [],
    bindings: [],
  },
}

async function makeEnvironment() {
  await createSiteEnvironmentRevision({
    id: "env_1",
    siteId: "site_1",
    variables: {},
    secretRefs: [],
    now: 100,
  })
}

async function makeReadyVersion() {
  await makeEnvironment()
  await createSiteVersionDraft({ ...versionInput, now: 110 })
  await putSiteArtifact({
    digest: "c".repeat(64),
    bytes: new Uint8Array([1]),
    mediaType: "application/zip",
    fileCount: 1,
    now: 120,
  })
  await completeSiteVersion({ versionId: "version_1", artifactDigest: "c".repeat(64), now: 130 })
}

const deploymentInput = {
  id: "deployment_1",
  siteId: "site_1",
  versionId: "version_1",
  environmentRevisionId: "env_1",
}

describe("site project identity", () => {
  it("links to an existing project and normalizes the explicit source subpath", async () => {
    const site = await makeSite()

    expect(site).toMatchObject({
      id: "site_1",
      projectId: "project_1",
      sourceRoot: "/workspace",
      sourceSubpath: "apps/docs",
      executionTargetKey: "local",
      lifecycle: "active",
    })
    expect(await listSiteProjects()).toEqual([site])
  })

  it("rejects an absolute or escaping source subpath", async () => {
    await expect(
      createSiteProject({
        ...siteInput(),
        id: "site_absolute",
        sourceSubpath: "/etc",
      })
    ).rejects.toThrow("relative")

    await expect(
      createSiteProject({
        ...siteInput(),
        id: "site_escape",
        sourceSubpath: "../../etc",
      })
    ).rejects.toThrow("escape")
  })

  it("prevents duplicate Site bindings for the same project, root, subpath, and target", async () => {
    await makeSite()
    await expect(makeSite()).rejects.toThrow("already exists")
  })

  it("refuses a second Site on a Worker another Site already publishes to (F11)", async () => {
    await makeSite()
    // Purge deletes a Site's managed resources, all of which hang off the
    // Worker: two Sites on one Worker meant purging one took the other down.
    await expect(
      createSiteProject({
        ...siteInput(),
        id: "site_2",
        sourceSubpath: "apps/blog",
        providerConfig: { workerName: " Cognia-Docs ", accountId: "account_1" },
      })
    ).rejects.toThrow('Site "Docs" already publishes to this Cloudflare Worker')

    // Another account's Worker of the same name is a different Worker.
    await expect(
      createSiteProject({
        ...siteInput(),
        id: "site_3",
        sourceSubpath: "apps/blog",
        providerConfig: { workerName: "cognia-docs", accountId: "account_2" },
      })
    ).resolves.toMatchObject({ id: "site_3" })
  })

  it("lets only one of two Sites created at once take the Worker (D12)", async () => {
    const outcomes = await Promise.allSettled([
      createSiteProject(siteInput()),
      createSiteProject({ ...siteInput(), id: "site_2", sourceSubpath: "apps/blog" }),
    ])
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"])
    expect(await listSiteProjects()).toHaveLength(1)
  })

  it("stores the target trimmed and refuses a blank one (S17)", async () => {
    const site = await createSiteProject({
      ...siteInput(),
      providerConfig: { workerName: " cognia-docs ", accountId: " account_1 ", zoneId: "  " },
    })
    expect(site.providerConfig).toEqual({ workerName: "cognia-docs", accountId: "account_1" })
    await expect(
      createSiteProject({
        ...siteInput(),
        id: "site_2",
        sourceSubpath: "apps/blog",
        providerConfig: { workerName: "  ", accountId: "account_1" },
      })
    ).rejects.toThrow("Worker name is required")
  })

  it("frees the Worker once the Site that used it is deleted", async () => {
    await makeSite()
    await setSiteLifecycle("site_1", "taken-down", 150)
    await setSiteLifecycle("site_1", "deleting", 180)
    await setSiteLifecycle("site_1", "deleted", 200)
    await expect(
      createSiteProject({ ...siteInput(), id: "site_2", sourceSubpath: "apps/blog" })
    ).resolves.toMatchObject({ id: "site_2" })
  })
})

describe("immutable artifacts, environment revisions, and versions", () => {
  it("stores artifact bytes by digest and refuses digest collisions", async () => {
    const first = await putSiteArtifact({
      digest: "a".repeat(64),
      bytes: new Uint8Array([1, 2, 3]),
      mediaType: "application/gzip",
      fileCount: 4,
      now: 100,
    })
    const same = await putSiteArtifact({
      digest: "a".repeat(64),
      bytes: new Uint8Array([1, 2, 3]),
      mediaType: "application/gzip",
      fileCount: 4,
      now: 200,
    })

    expect(same).toEqual(first)
    expect((await getSiteArtifact(first.digest))?.bytes).toEqual(new Uint8Array([1, 2, 3]))
    expect(await hasSiteArtifact(first.digest.toUpperCase())).toBe(true)
    expect(await hasSiteArtifact("f".repeat(64))).toBe(false)

    await expect(
      putSiteArtifact({
        digest: "a".repeat(64),
        bytes: new Uint8Array([9]),
        mediaType: "application/gzip",
        fileCount: 1,
      })
    ).rejects.toThrow("digest collision")
  })

  it("creates immutable environment revisions containing secret references, never values", async () => {
    await makeSite()
    const revision = await createSiteEnvironmentRevision({
      id: "env_1",
      siteId: "site_1",
      variables: { API_ORIGIN: "https://api.example.com" },
      secretRefs: [{ key: "API_TOKEN", credentialId: "site_1:API_TOKEN", revision: "rev_2" }],
      now: 120,
    })

    expect(revision.sequence).toBe(1)
    expect(revision.secretRefs).toEqual([
      { key: "API_TOKEN", credentialId: "site_1:API_TOKEN", revision: "rev_2" },
    ])
    expect(JSON.stringify(revision)).not.toContain("secretValue")
  })

  it("completes a version only when its immutable artifact and environment revision exist", async () => {
    await makeSite()
    await createSiteEnvironmentRevision({
      id: "env_1",
      siteId: "site_1",
      variables: {},
      secretRefs: [],
      now: 110,
    })
    const draft = await createSiteVersionDraft({
      id: "version_1",
      siteId: "site_1",
      environmentRevisionId: "env_1",
      source: {
        commitSha: "abc123",
        dirty: false,
        lockfileDigest: "b".repeat(64),
        inputDigest: "c".repeat(64),
      },
      build: {
        command: "pnpm build",
        runtime: "node@24.4.1",
        packageManager: "pnpm@10.13.1",
        compatibilityDate: "2026-07-18",
        compatibilityFlags: ["nodejs_compat"],
        routes: [],
        bindings: [],
      },
      now: 120,
    })
    expect(draft.sequence).toBe(1)
    expect(draft.status).toBe("building")

    await expect(
      completeSiteVersion({
        versionId: "version_1",
        artifactDigest: "d".repeat(64),
        now: 130,
      })
    ).rejects.toThrow("artifact")

    await putSiteArtifact({
      digest: "d".repeat(64),
      bytes: new Uint8Array([4, 5]),
      mediaType: "application/gzip",
      fileCount: 2,
      now: 130,
    })
    const ready = await completeSiteVersion({
      versionId: "version_1",
      artifactDigest: "d".repeat(64),
      now: 140,
    })
    expect(ready).toMatchObject({ status: "ready", completedAt: 140 })
    // Denormalized in the same transaction that already holds the artifact row.
    // Reading it back later to recover these two integers structured-clones the
    // whole archive, which is what the versions tab used to do per version.
    expect(ready.artifactSize).toBe(2)
    expect(ready.artifactFileCount).toBe(2)

    await expect(
      completeSiteVersion({
        versionId: "version_1",
        artifactDigest: "d".repeat(64),
      })
    ).rejects.toThrow("immutable")
  })
})

describe("durable site operations", () => {
  it("records the operation, its lease and its journal in one step", async () => {
    await makeSite()
    const { operation, started } = await startSiteOperation(request("op_1", "provision"))
    expect(started).toBe(true)
    expect(operation).toMatchObject({
      id: "op_1",
      status: "running",
      leaseOwner: "me",
      leaseExpiresAt: 1_100,
      attemptCount: 1,
    })
    await expect(
      completeSiteOperation({ operationId: "op_1", leaseOwner: "window_2", now: 120 })
    ).rejects.toThrow("lease")
    await completeSiteOperation({ operationId: "op_1", leaseOwner: "me", now: 130 })
    expect(await getSiteOperation("op_1")).toMatchObject({ status: "succeeded", completedAt: 130 })
    const events = await listSiteOperationEvents("op_1")
    expect(events.map((event) => [event.sequence, event.type])).toEqual([
      [1, "queued"],
      [2, "claimed"],
      [3, "succeeded"],
    ])
  })

  it("numbers events past the tenth and the hundredth (D25)", async () => {
    await makeSite()
    await startSiteOperation(request("op_1", "provision"))
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await markSiteOperationForReconcile({
        operationId: "op_1",
        leaseOwner: "me",
        message: "timeout",
        now: 200,
      })
      await takeOverSiteOperation({ operationId: "op_1", ...lease, now: 200 })
    }
    const sequences = (await listSiteOperationEvents("op_1")).map((event) => event.sequence)
    expect(sequences).toEqual(Array.from({ length: 102 }, (_, index) => index + 1))
  })

  it("creates what the operation drives with it, or neither", async () => {
    await makeSite()
    await makeEnvironment()
    // The deployment names a version that does not exist, so nothing is stored.
    await expect(
      startSiteOperation(request("op_1", "deploy", { deployment: deploymentInput }))
    ).rejects.toThrow("ready version")
    expect(await getSiteOperation("op_1")).toBeUndefined()

    const { operation } = await startSiteOperation(
      request("op_2", "build", { version: versionInput })
    )
    expect(operation.versionId).toBe("version_1")
    expect(await getSiteVersion("version_1")).toMatchObject({ status: "building" })
  })

  it("records a result and its completion together (D08, D19)", async () => {
    await makeSite()
    await makeEnvironment()
    await startSiteOperation(request("op_1", "build", { version: versionInput }))
    const digest = "d".repeat(64)
    const finish = (leaseOwner: string) =>
      completeSiteOperation({
        operationId: "op_1",
        leaseOwner,
        now: 200,
        apply: async () => {
          await putSiteArtifact({
            digest,
            bytes: new Uint8Array([1]),
            mediaType: "application/zip",
            fileCount: 1,
          })
          return completeSiteVersion({ versionId: "version_1", artifactDigest: digest })
        },
      })
    await expect(finish("someone-else")).rejects.toThrow("lease")
    expect(await hasSiteArtifact(digest)).toBe(false)
    expect(await getSiteVersion("version_1")).toMatchObject({ status: "building" })

    await expect(finish("me")).resolves.toMatchObject({ status: "ready" })
    expect(await getSiteOperation("op_1")).toMatchObject({ status: "succeeded" })
  })

  it("ends the version or deployment an operation was driving with it (D08, D11)", async () => {
    await makeSite()
    await makeReadyVersion()
    await startSiteOperation(
      request("op_1", "build", { version: { ...versionInput, id: "version_2" } })
    )
    await failSiteOperation({ operationId: "op_1", leaseOwner: "me", message: "exit 1", now: 200 })
    expect(await getSiteVersion("version_2")).toMatchObject({
      status: "failed",
      failureMessage: "exit 1",
    })

    await startSiteOperation(request("op_2", "deploy", { deployment: deploymentInput }))
    await failSiteOperation({
      operationId: "op_2",
      leaseOwner: "me",
      message: "403",
      providerRequestId: "ray_1",
      now: 210,
    })
    expect(await getSiteDeployment("deployment_1")).toMatchObject({
      status: "failed",
      failureMessage: "403",
    })
    expect(await getSiteOperation("op_2")).toMatchObject({
      status: "failed",
      errorMessage: "403",
      providerRequestId: "ray_1",
      completedAt: 210,
    })
  })
})

describe("the lifecycle decides what may start (D02, D13, D10)", () => {
  it("starts no deploy, build or new entry on a Site that is down", async () => {
    await makeSite()
    await setSiteLifecycle("site_1", "taken-down", 150)
    for (const type of ["deploy", "build", "takedown"] as const) {
      await expect(startSiteOperation(request("op_1", type))).rejects.toThrow(
        `cannot start a ${type} while the Site is taken-down`
      )
    }
    await expect(
      startSiteOperation(request("op_1", "domain", { requiresActive: true }))
    ).rejects.toThrow("cannot start a domain while the Site is taken-down")
    // Removing a domain, restoring and purging are what a taken-down Site is for.
    await expect(startSiteOperation(request("op_2", "domain"))).resolves.toMatchObject({
      started: true,
    })
  })

  it("moves to deleting with the purge, and back when it fails", async () => {
    await makeSite()
    await setSiteLifecycle("site_1", "taken-down", 150)
    await startSiteOperation(request("op_1", "purge"))
    expect(await getSiteProject("site_1")).toMatchObject({ lifecycle: "deleting" })
    await expect(startSiteOperation(request("op_2", "upload"))).rejects.toThrow("deleting")
    await failSiteOperation({ operationId: "op_1", leaseOwner: "me", message: "403", now: 200 })
    expect(await getSiteProject("site_1")).toMatchObject({ lifecycle: "taken-down" })
  })

  it("refuses to purge while anything is unfinished, whatever its kind", async () => {
    await makeSite()
    await startSiteOperation(request("op_1", "provision"))
    await markSiteOperationForReconcile({
      operationId: "op_1",
      leaseOwner: "me",
      message: "timeout",
      now: 120,
    })
    await setSiteLifecycle("site_1", "taken-down", 150)
    await expect(startSiteOperation(request("op_2", "purge"))).rejects.toThrow(
      "a provision for this Site needs reconciliation first"
    )
    expect(await getSiteProject("site_1")).toMatchObject({ lifecycle: "taken-down" })
  })
})

describe("operations whose host stopped", () => {
  it("hands an expired one over once, without counting it as an attempt", async () => {
    await makeSite()
    await startSiteOperation(request("op_1", "upload"))
    const interrupted = (now: number) =>
      listInterruptedSiteOperations({ executionTargetKey: "local", siteId: "site_1", now })
    expect(await interrupted(1_100)).toEqual([])
    expect(await nextSiteLeaseExpiry("local")).toBe(1_100)
    expect(await interrupted(1_101)).toHaveLength(1)

    const take = (leaseOwner: string) =>
      takeOverSiteOperation({ operationId: "op_1", leaseOwner, leaseMs: 500, now: 1_101 })
    const [first, second] = await Promise.all([take("window_2"), take("window_3")])
    expect([first, second].filter(Boolean)).toEqual([
      expect.objectContaining({ status: "running", attemptCount: 1 }),
    ])
    // The one who lost it can no longer write to the provider under it.
    await expect(
      beginSiteProviderWrite({ operationId: "op_1", ...lease, now: 1_102 })
    ).rejects.toThrow("not held")
  })

  it("gives a waiting operation to one reconciler only (S02)", async () => {
    await makeSite()
    await startSiteOperation(request("op_1", "upload"))
    await markSiteOperationForReconcile({
      operationId: "op_1",
      leaseOwner: "me",
      message: "timeout",
      now: 120,
    })
    const take = (leaseOwner: string) =>
      takeOverSiteOperation({ operationId: "op_1", leaseOwner, leaseMs: 500, now: 130 })
    const taken = await Promise.all([take("window_2"), take("window_3")])
    expect(taken.filter(Boolean)).toHaveLength(1)
  })

  it("remembers what was about to be sent, and renews the lease each time (D23)", async () => {
    await makeSite()
    await startSiteOperation(request("op_1", "deploy"))
    await beginSiteProviderWrite({ operationId: "op_1", ...lease, creates: ["route:a"], now: 900 })
    await beginSiteProviderWrite({ operationId: "op_1", ...lease, creates: ["route:b"], now: 950 })
    expect(await getSiteOperation("op_1")).toMatchObject({
      providerWriteStartedAt: 900,
      creates: ["route:a", "route:b"],
      leaseExpiresAt: 1_950,
    })
  })

  it("keeps the first reason while reconciliation keeps failing", async () => {
    await makeSite()
    await startSiteOperation(request("op_1", "upload"))
    const wait = (message: string) =>
      markSiteOperationForReconcile({ operationId: "op_1", leaseOwner: "me", message, now: 120 })
    await wait("Cloudflare version upload timed out")
    await takeOverSiteOperation({ operationId: "op_1", ...lease, now: 130 })
    await wait("Cloudflare version has not converged")
    expect(await getSiteOperation("op_1")).toMatchObject({
      errorMessage: "Cloudflare version upload timed out",
    })
    expect((await listSiteOperationEvents("op_1")).at(-1)).toMatchObject({
      message: "Cloudflare version has not converged",
    })
  })
})

describe("deployments", () => {
  it("deploys only ready versions and supersedes the previous active deployment", async () => {
    await makeSite()
    await createSiteEnvironmentRevision({
      id: "env_1",
      siteId: "site_1",
      variables: {},
      secretRefs: [],
      now: 100,
    })
    await createSiteVersionDraft({
      id: "version_1",
      siteId: "site_1",
      environmentRevisionId: "env_1",
      source: {
        commitSha: "abc",
        dirty: false,
        lockfileDigest: "a".repeat(64),
        inputDigest: "b".repeat(64),
      },
      build: {
        command: "pnpm build",
        runtime: "node@24",
        packageManager: "pnpm@10",
        compatibilityDate: "2026-07-18",
        compatibilityFlags: [],
        routes: [],
        bindings: [],
      },
      now: 110,
    })
    await expect(
      createSiteDeployment({
        id: "deployment_1",
        siteId: "site_1",
        versionId: "version_1",
        environmentRevisionId: "env_1",
        now: 120,
      })
    ).rejects.toThrow("ready")
    await putSiteArtifact({
      digest: "c".repeat(64),
      bytes: new Uint8Array([1]),
      mediaType: "application/gzip",
      fileCount: 1,
      now: 120,
    })
    await completeSiteVersion({
      versionId: "version_1",
      artifactDigest: "c".repeat(64),
      now: 130,
    })
    await createSiteDeployment({
      id: "deployment_1",
      siteId: "site_1",
      versionId: "version_1",
      environmentRevisionId: "env_1",
      now: 140,
    })
    await markSiteDeploymentActive({
      deploymentId: "deployment_1",
      providerDeploymentId: "cf_deployment_1",
      productionUrl: "https://docs.example.workers.dev",
      now: 150,
    })
    expect(await listSiteDeployments("site_1")).toEqual([
      expect.objectContaining({ id: "deployment_1", status: "active" }),
    ])
  })
})

describe("provider resource ownership and deletion", () => {
  it("never purges adopted/shared resources and prevents ownership rewriting", async () => {
    await makeSite()
    const managed = await recordSiteResource({
      id: "resource_managed",
      siteId: "site_1",
      provider: "cloudflare",
      kind: "worker",
      providerResourceId: "worker_1",
      ownership: "managed",
      dependencies: [],
      now: 100,
    })
    const adopted = await recordSiteResource({
      id: "resource_adopted",
      siteId: "site_1",
      provider: "cloudflare",
      kind: "r2-bucket",
      providerResourceId: "bucket_1",
      ownership: "adopted",
      dependencies: [],
      now: 100,
    })

    expect(managed.ownership).toBe("managed")
    expect(adopted.ownership).toBe("adopted")
    await expect(
      recordSiteResource({ ...managed, ownership: "adopted", now: 200 })
    ).rejects.toThrow("ownership")
  })

  it("distinguishes takedown from metadata deletion and blocks deletion with live resources", async () => {
    await makeSite()
    await setSiteLifecycle("site_1", "taken-down", 200)
    await recordSiteResource({
      id: "resource_1",
      siteId: "site_1",
      provider: "cloudflare",
      kind: "worker",
      providerResourceId: "worker_1",
      ownership: "managed",
      dependencies: [],
      now: 210,
    })

    await expect(deleteSiteProjectMetadata("site_1")).rejects.toThrow("deletion lifecycle")
  })

  it("allows a definite purge failure to return to the retryable taken-down state", async () => {
    await makeSite()
    await setSiteLifecycle("site_1", "taken-down", 200)
    await setSiteLifecycle("site_1", "deleting", 210)
    await expect(setSiteLifecycle("site_1", "taken-down", 220)).resolves.toMatchObject({
      lifecycle: "taken-down",
    })
  })
})

describe("provider configuration", () => {
  it("sets the zone id that add-domain and zone-scoped analytics require", async () => {
    await makeSite()

    const updated = await updateSiteProviderConfig("site_1", "owner_1", { zoneId: " zone_1 " }, 200)

    expect(updated.providerConfig).toEqual({
      accountId: "account_1",
      workerName: "cognia-docs",
      zoneId: "zone_1",
    })
    expect(updated.updatedAt).toBe(200)
  })

  it("keeps untouched optional fields and clears the ones set to blank", async () => {
    await makeSite()
    await updateSiteProviderConfig("site_1", "owner_1", {
      zoneId: "zone_1",
      accessTeamName: "acme",
    })

    const kept = await updateSiteProviderConfig("site_1", "owner_1", { accessTeamName: "beta" })
    expect(kept.providerConfig.zoneId).toBe("zone_1")
    expect(kept.providerConfig.accessTeamName).toBe("beta")

    const cleared = await updateSiteProviderConfig("site_1", "owner_1", { zoneId: "   " })
    expect(cleared.providerConfig).not.toHaveProperty("zoneId")
    expect(cleared.providerConfig.accessTeamName).toBe("beta")
  })

  it("lets a draft's account and Worker be corrected until something exists there (D26)", async () => {
    await makeSite()
    const fixed = await updateSiteProviderConfig("site_1", "owner_1", { workerName: "docs-site" })
    expect(fixed.providerConfig).toEqual({ accountId: "account_1", workerName: "docs-site" })

    await recordSiteResource({
      id: "worker_1",
      siteId: "site_1",
      provider: "cloudflare",
      kind: "worker",
      providerResourceId: "docs-site",
      ownership: "adopted",
      dependencies: [],
    })
    // They identify every row already recorded in `siteResources`.
    await expect(
      updateSiteProviderConfig("site_1", "owner_1", { workerName: "someone-elses-worker" })
    ).rejects.toThrow("cannot change once the Site uses them")
    await expect(
      updateSiteProviderConfig("site_1", "owner_1", { zoneId: "zone_1", workerName: "docs-site" })
    ).resolves.toMatchObject({ providerConfig: { zoneId: "zone_1" } })
  })

  it("does not let a corrected Worker be one another Site publishes to", async () => {
    await makeSite()
    await createSiteProject({
      ...siteInput(),
      id: "site_2",
      sourceSubpath: "apps/blog",
      providerConfig: { workerName: "blog", accountId: "account_1" },
    })
    await expect(
      updateSiteProviderConfig("site_2", "owner_1", { workerName: "cognia-docs" })
    ).rejects.toThrow("already publishes")
  })

  it("refuses a non-owner and a site that is gone", async () => {
    await makeSite()

    await expect(
      updateSiteProviderConfig("site_1", "editor_1", { zoneId: "zone_1" })
    ).rejects.toThrow(/only the Site owner/)

    await expect(
      updateSiteProviderConfig("missing", "owner_1", { zoneId: "zone_1" })
    ).rejects.toThrow(/active site project not found/)

    await setSiteLifecycle("site_1", "taken-down")
    await setSiteLifecycle("site_1", "deleting")
    await expect(
      updateSiteProviderConfig("site_1", "owner_1", { zoneId: "zone_1" })
    ).rejects.toThrow(/active site project not found/)
  })
})

describe("abandoning an operation", () => {
  const abandon = (now: number) =>
    cancelSiteOperation({ operationId: "op_1", message: "gave up", now })

  it("moves an operation whose holder is gone to the terminal state only it writes", async () => {
    await makeSite()
    await makeReadyVersion()
    await startSiteOperation(request("op_1", "deploy", { deployment: deploymentInput }))

    const cancelled = await abandon(1_200)
    expect(cancelled).toMatchObject({
      status: "cancelled",
      errorMessage: "gave up",
      completedAt: 1_200,
      leaseOwner: undefined,
      leaseExpiresAt: undefined,
    })
    expect((await listSiteOperationEvents("op_1")).at(-1)).toMatchObject({
      type: "cancelled",
      message: "gave up",
    })
    // What it was driving ends with it.
    expect(await getSiteDeployment("deployment_1")).toMatchObject({ status: "failed" })
  })

  it("refuses to abandon an operation whose claimant still holds a live lease (A04)", async () => {
    // Clearing a live lease let the in-flight deploy finish anyway: the
    // journal said `cancelled` while the deployment became `active`.
    await makeSite()
    await startSiteOperation(request("op_1"))
    await expect(abandon(500)).rejects.toThrow("still running")
    expect(await getSiteOperation("op_1")).toMatchObject({ status: "running", leaseOwner: "me" })
  })

  it("refuses an operation that already finished, and one that does not exist", async () => {
    await makeSite()
    await expect(abandon(100)).rejects.toThrow(/not found/)
    await startSiteOperation(request("op_1"))
    await completeSiteOperation({ operationId: "op_1", leaseOwner: "me", now: 120 })
    await expect(abandon(200)).rejects.toThrow(/terminal state/)
  })
})

describe("submitting the same request again (A05, F04, F05)", () => {
  const again = (id: string, now: number) =>
    startSiteOperation(
      request(id, "domain", { idempotencyKey: "same", inputPayload: { attempt: id }, now })
    )

  it("reopens a closed attempt under the same key instead of returning the failure", async () => {
    await makeSite()
    await again("op_1", 100)
    await failSiteOperation({ operationId: "op_1", leaseOwner: "me", message: "403", now: 120 })

    await expect(again("op_2", 200)).resolves.toMatchObject({
      started: true,
      operation: {
        id: "op_1",
        status: "running",
        attemptCount: 2,
        createdAt: 100,
        inputPayload: { attempt: "op_2" },
      },
    })
    expect(await getSiteOperation("op_1")).not.toHaveProperty("errorMessage", "403")
    expect((await listSiteOperationEvents("op_1")).map((event) => event.message)).toContain(
      "Retry requested"
    )

    await cancelSiteOperation({ operationId: "op_1", message: "gave up", now: 9_000 })
    await expect(again("op_3", 9_100)).resolves.toMatchObject({ operation: { id: "op_1" } })
  })

  it("starts nothing for a request that succeeded, and refuses one still in flight", async () => {
    await makeSite()
    await again("op_1", 100)
    await expect(again("op_2", 101)).rejects.toThrow("a domain for this Site is still in progress")
    await completeSiteOperation({ operationId: "op_1", leaseOwner: "me", now: 120 })
    await expect(again("op_2", 200)).resolves.toMatchObject({
      started: false,
      operation: { id: "op_1", status: "succeeded" },
    })
  })

  it("refuses to reuse a key for different input", async () => {
    await makeSite()
    await again("op_1", 100)
    await expect(
      startSiteOperation(request("op_2", "domain", { idempotencyKey: "same", inputDigest: "x" }))
    ).rejects.toThrow("reused with different input")
  })
})

describe("one production change per Site at a time (A01)", () => {
  it("refuses any other change to traffic, entries or access while one is unfinished", async () => {
    await makeSite()
    await startSiteOperation(request("op_a", "deploy"))
    for (const type of ["deploy", "takedown", "domain", "access"] as const) {
      await expect(startSiteOperation(request("op_b", type))).rejects.toThrow(
        "a deploy for this Site is still in progress"
      )
    }
    // Work that never changes production goes on.
    await expect(startSiteOperation(request("op_c", "provision"))).resolves.toMatchObject({
      started: true,
    })
  })

  it("lets only one upload touch the Worker's newest version (S01)", async () => {
    await makeSite()
    await startSiteOperation(request("op_a", "upload"))
    await expect(startSiteOperation(request("op_b", "upload"))).rejects.toThrow("in progress")
  })

  it("names reconciliation when the unfinished one is waiting on it", async () => {
    await makeSite()
    await startSiteOperation(request("op_a", "deploy"))
    await markSiteOperationForReconcile({
      operationId: "op_a",
      leaseOwner: "me",
      message: "timeout",
      now: 120,
    })
    await expect(startSiteOperation(request("op_b", "takedown"))).rejects.toThrow(
      "a deploy for this Site needs reconciliation first"
    )
  })

  it("lets the next change through once the first finished", async () => {
    await makeSite()
    await startSiteOperation(request("op_a", "deploy"))
    await completeSiteOperation({ operationId: "op_a", leaseOwner: "me", now: 120 })
    await expect(startSiteOperation(request("op_b", "takedown"))).resolves.toMatchObject({
      started: true,
    })
  })
})

describe("what a takedown closes and a restore reopens (D05, D06)", () => {
  const open = {
    takenAt: 200,
    workersDev: { enabled: true, previewsEnabled: true },
    domains: [{ hostname: "docs.example.com", zoneId: "zone_1", ownership: "managed" as const }],
    routes: [],
  }
  const verification = {
    checkedAt: 200,
    state: "exposed" as const,
    entries: [{ url: "https://docs.example.com/", outcome: "exposed" as const, status: 200 }],
  }

  it("adds a retry's reading to the first one instead of replacing it", async () => {
    await makeSite()
    await recordSiteClosedEntries("site_1", open)
    // The retry finds workers.dev and the domain already closed.
    const merged = await recordSiteClosedEntries("site_1", {
      takenAt: 300,
      workersDev: { enabled: false, previewsEnabled: false },
      domains: [],
      routes: [{ zoneId: "zone_1", pattern: "example.com/*", ownership: "adopted" }],
    })
    expect(merged).toEqual({
      ...open,
      routes: [{ zoneId: "zone_1", pattern: "example.com/*", ownership: "adopted" }],
    })
    await forgetSiteClosedDomain("site_1", "docs.example.com")
    expect((await getSiteProject("site_1"))?.closedEntries?.domains).toEqual([])
  })

  it("forgets the entries when the takedown closed none of them", async () => {
    await makeSite()
    await startSiteOperation(request("op_1", "takedown"))
    await recordSiteClosedEntries("site_1", open)
    await failSiteOperation({ operationId: "op_1", leaseOwner: "me", message: "403", now: 200 })
    expect(await getSiteProject("site_1")).toMatchObject({ lifecycle: "active" })
    expect((await getSiteProject("site_1"))?.closedEntries).toBeUndefined()
  })

  it("takes the Site and its deployment down, and brings both back", async () => {
    await makeSite()
    await makeReadyVersion()
    await createSiteDeployment({ ...deploymentInput, now: 140 })
    await markSiteDeploymentActive({
      deploymentId: "deployment_1",
      providerDeploymentId: "cf_1",
      productionUrl: "https://docs.example.com",
      now: 150,
    })
    await recordSiteClosedEntries("site_1", open)
    await recordSiteTakedown({ siteId: "site_1", now: 200 })
    expect(await getSiteProject("site_1")).toMatchObject({ lifecycle: "taken-down" })
    expect(await getSiteDeployment("deployment_1")).toMatchObject({ status: "taken-down" })

    // Something else was deployed out of band: nothing is marked live.
    expect(await findRestorableSiteDeployment("site_1", "cf_other")).toBeUndefined()
    const deployment = await findRestorableSiteDeployment("site_1", "cf_1")
    expect(deployment?.id).toBe("deployment_1")
    await recordSiteRestore({
      siteId: "site_1",
      deploymentId: deployment?.id,
      productionUrl: "https://docs.team.workers.dev",
      now: 300,
    })
    expect(await getSiteProject("site_1")).toMatchObject({ lifecycle: "active" })
    expect((await getSiteProject("site_1"))?.closedEntries).toBeUndefined()
    expect(await getSiteDeployment("deployment_1")).toMatchObject({
      status: "active",
      productionUrl: "https://docs.team.workers.dev",
    })
  })

  it("keeps the exposed deployment as the one to restore, not the one it replaced", async () => {
    await makeSite()
    await makeReadyVersion()
    await createSiteDeployment({ ...deploymentInput, now: 140 })
    await markSiteDeploymentActive({
      deploymentId: "deployment_1",
      providerDeploymentId: "cf_1",
      now: 150,
    })
    await createSiteDeployment({ ...deploymentInput, id: "deployment_2", now: 160 })
    await markSiteDeploymentAccepted({
      deploymentId: "deployment_2",
      providerDeploymentId: "cf_2",
      now: 170,
    })
    await recordSiteTakedown({
      siteId: "site_1",
      exposed: {
        deploymentId: "deployment_2",
        entryVerification: verification,
        message: "exposed",
      },
      now: 200,
    })
    expect(await getSiteDeployment("deployment_1")).toMatchObject({ status: "superseded" })
    expect(await getSiteDeployment("deployment_2")).toMatchObject({
      status: "taken-down",
      failureMessage: "exposed",
      entryVerification: verification,
    })
  })
})

describe("a resource two Sites use (D01)", () => {
  const database = (siteId: string, ownership: "managed" | "shared") => ({
    id: `${siteId}:d1`,
    siteId,
    provider: "cloudflare" as const,
    kind: "d1-database" as const,
    providerResourceId: "db_1",
    displayName: "docs-db",
    ownership,
    dependencies: [],
    now: 100,
  })

  async function twoSites(accountId = "account_1") {
    await makeSite()
    await createSiteProject({
      ...siteInput(),
      id: "site_2",
      name: "Blog",
      sourceSubpath: "apps/blog",
      providerConfig: { workerName: "blog", accountId },
    })
  }

  it("is handed over, not deleted, while another Site references it", async () => {
    await twoSites()
    await recordSiteResource(database("site_1", "managed"))
    await recordSiteResource(database("site_2", "shared"))
    expect(await listSharedSiteResources("site_1")).toEqual({ "site_1:d1": ["Blog"] })
    await expect(claimSiteResourceDeletion("site_1:d1", 200)).resolves.toEqual({
      claimed: false,
      retainedBy: ["Blog"],
    })
    expect(await getSiteResource("site_1:d1")).toMatchObject({
      status: "orphaned",
      metadata: { retainedBy: "Blog" },
    })
  })

  it("is not confused with one of the same name in another account", async () => {
    await twoSites("account_2")
    await recordSiteResource(database("site_1", "managed"))
    await recordSiteResource(database("site_2", "shared"))
    await expect(claimSiteResourceDeletion("site_1:d1", 200)).resolves.toMatchObject({
      claimed: true,
    })
  })

  it("cannot be adopted once its deletion has been claimed", async () => {
    await twoSites()
    await recordSiteResource(database("site_1", "managed"))
    await claimSiteResourceDeletion("site_1:d1", 200)
    await expect(recordSiteResource(database("site_2", "shared"))).rejects.toThrow(
      'Site "Docs" is deleting this resource'
    )
  })
})

describe("which Sites can be forgotten (D04, D26)", () => {
  it("removes a draft that never reached the provider", async () => {
    await makeSite()
    await makeEnvironment()
    await startSiteOperation(request("op_1", "provision"))
    await failSiteOperation({ operationId: "op_1", leaseOwner: "me", message: "403", now: 120 })
    await deleteSiteProjectMetadata("site_1")
    expect(await getSiteProject("site_1")).toBeUndefined()
  })

  it("keeps a draft whose abandoned operation may have created something", async () => {
    await makeSite()
    await startSiteOperation(request("op_1", "provision"))
    await beginSiteProviderWrite({ operationId: "op_1", ...lease, now: 110 })
    await cancelSiteOperation({ operationId: "op_1", message: "gave up", now: 9_000 })
    await expect(assertSiteMetadataDeletable("site_1")).rejects.toThrow("deletion lifecycle")
  })

  it("does not wait for what a finished purge handed over", async () => {
    await makeSite()
    const worker = {
      siteId: "site_1",
      provider: "cloudflare" as const,
      dependencies: [],
      now: 100,
    }
    await recordSiteResource({
      ...worker,
      id: "worker",
      kind: "worker",
      providerResourceId: "cognia-docs",
      ownership: "adopted",
      status: "orphaned",
    })
    await recordSiteResource({
      ...worker,
      id: "version",
      kind: "worker-version",
      providerResourceId: "ver_1",
      ownership: "managed",
      status: "orphaned",
    })
    for (const lifecycle of ["taken-down", "deleting", "deleted"] as const) {
      await setSiteLifecycle("site_1", lifecycle, 200)
    }
    await expect(deleteSiteProjectMetadata("site_1")).resolves.toBeUndefined()
  })
})

describe("deployment receipts and restore (A02, F05, F03)", () => {
  async function readyDeployment() {
    await makeReadyVersion()
    return createSiteDeployment({ ...deploymentInput, now: 140 })
  }

  it("records the provider's deployment id the moment it is accepted", async () => {
    await makeSite()
    await readyDeployment()
    await expect(
      markSiteDeploymentAccepted({
        deploymentId: "deployment_1",
        providerDeploymentId: "cf_dep_1",
        now: 150,
      })
    ).resolves.toMatchObject({ status: "deploying", providerDeploymentId: "cf_dep_1" })
  })

  it("never marks a deployment active on a Site that was taken down meanwhile (A01)", async () => {
    await makeSite()
    await readyDeployment()
    await setSiteLifecycle("site_1", "taken-down", 145)
    await expect(
      markSiteDeploymentActive({
        deploymentId: "deployment_1",
        providerDeploymentId: "cf_dep_1",
        productionUrl: "https://docs.example.com",
        now: 150,
      })
    ).rejects.toThrow("not active")
  })

  it("keeps the entry check on the deployment, and a later check replaces it", async () => {
    await makeSite()
    await readyDeployment()
    const first = {
      checkedAt: 150,
      state: "unverified" as const,
      entries: [{ url: "https://docs.example.com/", outcome: "unverified" as const }],
    }
    await markSiteDeploymentActive({
      deploymentId: "deployment_1",
      providerDeploymentId: "cf_dep_1",
      productionUrl: "https://docs.example.com",
      entryVerification: first,
      now: 150,
    })
    const second = {
      checkedAt: 300,
      state: "protected" as const,
      entries: [{ url: "https://docs.example.com/", outcome: "protected" as const, status: 302 }],
    }
    await expect(
      setSiteDeploymentEntryVerification("deployment_1", second, 300)
    ).resolves.toMatchObject({ status: "active", entryVerification: second })
  })

  it("moves the live deployment's address and leaves history alone", async () => {
    await makeSite()
    await readyDeployment()
    await markSiteDeploymentActive({
      deploymentId: "deployment_1",
      providerDeploymentId: "cf_dep_1",
      productionUrl: "https://docs.team.workers.dev",
      now: 150,
    })
    await setLiveSiteProductionUrl("site_1", "https://docs.example.com", 200)
    expect(await getSiteDeployment("deployment_1")).toMatchObject({
      productionUrl: "https://docs.example.com",
    })
    await recordSiteTakedown({ siteId: "site_1", now: 210 })
    await setLiveSiteProductionUrl("site_1", undefined, 220)
    expect(await getSiteDeployment("deployment_1")).toMatchObject({
      productionUrl: "https://docs.example.com",
    })
  })
})

describe("sweepSiteArtifacts (A07)", () => {
  async function storedVersion(id: string, digest: string, sequence: number) {
    await putSiteArtifact({
      digest,
      bytes: new Uint8Array([sequence]),
      mediaType: "application/zip",
      fileCount: 1,
      now: 100,
    })
    await createSiteVersionDraft({
      id,
      siteId: "site_1",
      environmentRevisionId: "env_1",
      source: { commitSha: id, dirty: false, lockfileDigest: "a", inputDigest: id },
      build: {
        command: "pnpm build",
        runtime: "node@24",
        packageManager: "pnpm@10",
        compatibilityDate: "2026-07-18",
        compatibilityFlags: [],
        routes: [],
        bindings: [],
      },
      now: 110,
    })
    await completeSiteVersion({ versionId: id, artifactDigest: digest, now: 120 })
  }

  it("deletes archives, their build logs and marks versions in one transaction", async () => {
    await makeSite()
    await createSiteEnvironmentRevision({
      id: "env_1",
      siteId: "site_1",
      variables: {},
      secretRefs: [],
      now: 100,
    })
    await storedVersion("version_1", "1".repeat(64), 1)
    await storedVersion("version_2", "2".repeat(64), 2)

    const result = await sweepSiteArtifacts((snapshot) => {
      expect(snapshot.digests.sort()).toEqual(["1".repeat(64), "2".repeat(64)])
      expect(snapshot.sites[0].versions.map((row) => row.id).sort()).toEqual([
        "version_1",
        "version_2",
      ])
      return { doomed: ["1".repeat(64)], collectVersionIds: ["version_1"] }
    }, 500)

    expect(result.plan.doomed).toEqual(["1".repeat(64)])
    expect(await getSiteArtifact("1".repeat(64))).toBeUndefined()
    expect(await getSiteArtifact("2".repeat(64))).toBeDefined()
    const versions = await getDb().siteVersions.toArray()
    expect(versions.find((row) => row.id === "version_1")?.artifactCollectedAt).toBe(500)
    expect(versions.find((row) => row.id === "version_2")?.artifactCollectedAt).toBeUndefined()
  })

  it("applies nothing when deciding throws", async () => {
    await makeSite()
    await createSiteEnvironmentRevision({
      id: "env_1",
      siteId: "site_1",
      variables: {},
      secretRefs: [],
      now: 100,
    })
    await storedVersion("version_1", "1".repeat(64), 1)
    await expect(
      sweepSiteArtifacts(() => {
        throw new Error("boom")
      }, 500)
    ).rejects.toThrow("boom")
    expect(await getSiteArtifact("1".repeat(64))).toBeDefined()
  })
})

describe("deleting a Site's metadata tombstones what a paired client mirrors", () => {
  it("records one tombstone per deleted row, at one watermark, and none for logs", async () => {
    await makeSite()
    await createSiteEnvironmentRevision({
      id: "env_1",
      siteId: "site_1",
      variables: {},
      secretRefs: [],
      now: 100,
    })
    await putSiteArtifact({
      digest: "d".repeat(64),
      bytes: new Uint8Array([1]),
      mediaType: "application/zip",
      fileCount: 1,
      now: 100,
    })
    await createSiteVersionDraft({
      id: "version_1",
      siteId: "site_1",
      environmentRevisionId: "env_1",
      source: { commitSha: "abc", dirty: false, lockfileDigest: "a", inputDigest: "b" },
      build: {
        command: "pnpm build",
        runtime: "node@24",
        packageManager: "pnpm@10",
        compatibilityDate: "2026-07-18",
        compatibilityFlags: [],
        routes: [],
        bindings: [],
      },
      now: 110,
    })
    await completeSiteVersion({ versionId: "version_1", artifactDigest: "d".repeat(64), now: 120 })
    await createSiteDeployment({
      id: "deployment_1",
      siteId: "site_1",
      versionId: "version_1",
      environmentRevisionId: "env_1",
      now: 130,
    })
    await startSiteOperation(request("op_1", "provision", { now: 140 }))
    await completeSiteOperation({ operationId: "op_1", leaseOwner: "me", now: 145 })
    await recordSiteResource({
      id: "resource_1",
      siteId: "site_1",
      provider: "cloudflare",
      kind: "worker-route",
      providerResourceId: "route_1",
      ownership: "adopted",
      dependencies: [],
      now: 150,
    })
    await setSiteLifecycle("site_1", "taken-down", 160)
    await setSiteLifecycle("site_1", "deleting", 170)
    await setSiteLifecycle("site_1", "deleted", 180)

    await deleteSiteProjectMetadata("site_1")

    const tombstones = await getDb().syncTombstones.toArray()
    const byTable = (table: string) =>
      tombstones
        .filter((row) => row.table === table)
        .map((row) => row.id)
        .sort()
    expect(byTable("siteProjects")).toEqual(["site_1"])
    expect(byTable("siteVersions")).toEqual(["version_1"])
    expect(byTable("siteEnvironmentRevisions")).toEqual(["env_1"])
    expect(byTable("siteDeployments")).toEqual(["deployment_1"])
    expect(byTable("siteOperations")).toEqual(["op_1"])
    expect(byTable("siteOperationEvents")).toEqual(["op_1:1", "op_1:2", "op_1:3"])
    expect(byTable("siteResources")).toEqual(["resource_1"])
    // Build logs and archives never cross, so nothing tombstones them.
    expect(byTable("siteBuildLogs")).toEqual([])
    expect(byTable("siteArtifacts")).toEqual([])
    expect(new Set(tombstones.map((row) => row.deletedAt)).size).toBe(1)
  })

  it("writes no tombstone when the delete is refused", async () => {
    await makeSite()
    await startSiteOperation(request("op_1", "provision"))
    await expect(deleteSiteProjectMetadata("site_1")).rejects.toThrow("operations remain")
    expect(await getDb().syncTombstones.count()).toBe(0)
  })
})

describe("paired overview reads", () => {
  it("lists the newest operations across Sites, newest first, up to the limit", async () => {
    await makeSite()
    for (const [id, now] of [
      ["op_a", 100],
      ["op_b", 300],
      ["op_c", 200],
    ] as const) {
      await startSiteOperation(request(id, "reconcile", { now }))
    }
    expect((await listRecentSiteOperations(2)).map((row) => row.id)).toEqual(["op_b", "op_c"])
  })

  it("returns the versions that exist among the ids asked for", async () => {
    await makeSite()
    await createSiteEnvironmentRevision({
      id: "env_1",
      siteId: "site_1",
      variables: {},
      secretRefs: [],
      now: 100,
    })
    await createSiteVersionDraft({
      id: "version_1",
      siteId: "site_1",
      environmentRevisionId: "env_1",
      source: { commitSha: "abc", dirty: false, lockfileDigest: "a", inputDigest: "b" },
      build: {
        command: "pnpm build",
        runtime: "node@24",
        packageManager: "pnpm@10",
        compatibilityDate: "2026-07-18",
        compatibilityFlags: [],
        routes: [],
        bindings: [],
      },
      now: 110,
    })
    expect(
      (await listSiteVersionsByIds(["version_1", "version_ghost"])).map((row) => row.id)
    ).toEqual(["version_1"])
    expect(await listSiteVersionsByIds([])).toEqual([])
  })
})
