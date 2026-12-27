import { nanoid } from "nanoid"

import {
  appendSiteBuildPhaseEvent,
  completeSiteOperation,
  completeSiteVersion,
  failSiteOperation,
  getSiteEnvironmentRevision,
  getSiteProject,
  putSiteArtifact,
  putSiteBuildLog,
  startSiteOperation,
} from "@/lib/db/sites"
import { mapBounded } from "@/lib/utils/map-bounded"
import {
  packageSiteArtifact,
  type PackagedSiteArtifact,
  type SiteArtifactFile,
} from "./artifact-package"
import { buildLogRowFrom, buildPhaseMessage } from "./build-log"
import { resolveSiteBuildSource } from "./build-source"
import { assertSiteAuthoringCapability } from "./authoring-policy"
import { runConfinedSiteBuild, type ConfinedSiteBuildResult } from "./confined-build"
import { parseSiteHostingManifest } from "./manifest"
import { SITE_MANIFEST_RELATIVE_PATH } from "./manifest-file"
import {
  openSiteSource,
  siteSourceDir,
  siteSourcePath,
  type OpenSiteSource,
  type SiteSourceFiles,
} from "./source-files"
import { measureSiteToolchain } from "./toolchain"
import { assertSelfContainedWorker } from "./worker-entry"
import type {
  SiteBuildPhase,
  SiteBuildSnapshot,
  SiteProjectRow,
  SiteVersionRow,
} from "@cognia/plugin-contract/types/sites"

const CONCURRENT_READS = 8

interface BuildVersionDeps {
  now: () => number
  newId: (prefix: string) => string
  leaseOwner: string
  openSource: OpenSiteSource
  resolveSource: typeof resolveSiteBuildSource
  runBuild: typeof runConfinedSiteBuild
  /** Asks the sandbox for each tool's version, through {@link runBuild}. */
  measureToolchain: typeof measureSiteToolchain
  getSite: typeof getSiteProject
  getEnvironment: typeof getSiteEnvironmentRevision
  startOperation: typeof startSiteOperation
  putArtifact: typeof putSiteArtifact
  completeVersion: typeof completeSiteVersion
  completeOperation: typeof completeSiteOperation
  failOperation: typeof failSiteOperation
  appendPhaseEvent: typeof appendSiteBuildPhaseEvent
  putBuildLog: typeof putSiteBuildLog
}

function defaults(): BuildVersionDeps {
  return {
    now: Date.now,
    newId: (prefix) => `${prefix}_${nanoid()}`,
    leaseOwner: `sites-build-${nanoid()}`,
    openSource: openSiteSource,
    resolveSource: resolveSiteBuildSource,
    runBuild: runConfinedSiteBuild,
    measureToolchain: measureSiteToolchain,
    getSite: getSiteProject,
    getEnvironment: getSiteEnvironmentRevision,
    startOperation: startSiteOperation,
    putArtifact: putSiteArtifact,
    completeVersion: completeSiteVersion,
    completeOperation: completeSiteOperation,
    failOperation: failSiteOperation,
    appendPhaseEvent: appendSiteBuildPhaseEvent,
    putBuildLog: putSiteBuildLog,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function failure(result: ConfinedSiteBuildResult, phase: string): Error | undefined {
  if (result.timedOut) return new Error(`Site ${phase} timed out`)
  if (result.exitCode !== 0) {
    return new Error(result.stderr.trim() || result.stdout.trim() || `Site ${phase} failed`)
  }
  return undefined
}

/**
 * The Worker entry and everything under the assets folder, with paths relative
 * to the Site's own folder.
 */
export async function collectSiteBuildOutput(
  site: Pick<SiteProjectRow, "sourceSubpath">,
  output: { entry: string; assets?: string },
  source: SiteSourceFiles
): Promise<SiteArtifactFile[]> {
  const read = async (path: string): Promise<SiteArtifactFile> => {
    const sourcePath = siteSourcePath(site, path)
    const { exists, isDir, isSymlink, size } = await source.stat(sourcePath)
    if (isSymlink) throw new Error(`Site build output cannot contain symlinks: ${path}`)
    if (!exists || isDir) throw new Error(`Site build output is missing the file ${path}`)
    return { path, bytes: await source.readBytes(sourcePath, size) }
  }
  const walk = async (folder: string): Promise<string[]> => {
    const paths: string[] = []
    for (const entry of await source.list(siteSourcePath(site, folder))) {
      // By name: the listing reports where a linked parent folder really is.
      const child = `${folder}/${entry.path.slice(entry.path.lastIndexOf("/") + 1)}`
      if (entry.isDir) paths.push(...(await walk(child)))
      else paths.push(child)
    }
    return paths
  }
  const paths = new Set([output.entry, ...(output.assets ? await walk(output.assets) : [])])
  return mapBounded([...paths], CONCURRENT_READS, read)
}

export interface BuildAndSaveSiteVersionInput {
  /** A running sandbox command settles before cancellation stops the next phase. */
  signal?: AbortSignal
  siteId: string
  environmentRevisionId: string
  runtime: string
  packageManager: string
  installNetworkHosts?: string[]
  buildNetworkHosts?: string[]
  actorAccountId?: string
}

export async function buildAndSaveSiteVersion(
  input: BuildAndSaveSiteVersionInput,
  dependencies?: Partial<BuildVersionDeps>
): Promise<SiteVersionRow> {
  const deps = { ...defaults(), ...dependencies }
  input.signal?.throwIfAborted()
  const site = await deps.getSite(input.siteId)
  if (!site || site.lifecycle !== "active") throw new Error("active site project not found")
  assertSiteAuthoringCapability(site.authoringPolicy, input.actorAccountId ?? "local-user", "edit")
  if ((site.executionTarget as { kind?: unknown }).kind !== "local") {
    throw new Error("Sites builds require the selected local execution host")
  }
  const environment = await deps.getEnvironment(input.environmentRevisionId)
  if (!environment || environment.siteId !== site.id)
    throw new Error("Site environment revision not found")
  const sourceDir = siteSourceDir(site)
  const files = deps.openSource(site.sourceRoot)
  const manifest = parseSiteHostingManifest(
    await files.readText(siteSourcePath(site, SITE_MANIFEST_RELATIVE_PATH))
  )
  const source = await deps.resolveSource(site, manifest)
  // Asked before anything is drafted: a version records the toolchain it was
  // built with, so one the sandbox cannot provide never becomes a version.
  input.signal?.throwIfAborted()
  const toolchain = await deps.measureToolchain(
    {
      runtime: input.runtime,
      packageManager: input.packageManager,
      sandbox: { cwd: sourceDir, writableRoots: [sourceDir], readableRoots: [site.sourceRoot] },
      packageManagerNetworkHosts: input.installNetworkHosts,
    },
    deps.runBuild
  )

  input.signal?.throwIfAborted()
  const versionId = deps.newId("siteversion")
  const { notFoundHandling } = manifest.cloudflare
  const build: SiteBuildSnapshot = {
    command: JSON.stringify(manifest.build.command),
    runtime: input.runtime,
    packageManager: input.packageManager,
    toolchain,
    compatibilityDate: manifest.cloudflare.compatibilityDate,
    compatibilityFlags: manifest.cloudflare.compatibilityFlags,
    routes: manifest.cloudflare.routes ?? [],
    bindings: manifest.cloudflare.bindings.map((binding) => ({
      kind: binding.kind,
      name: binding.name,
      resourceName: binding.resourceName,
      resourceId: binding.providerResourceId,
    })),
    ...(notFoundHandling ? { notFoundHandling } : {}),
    // Part of the build's provenance: two versions from the same commit
    // with different network allowances are not the same build.
    installNetworkHosts: [...(input.installNetworkHosts ?? [])],
    buildNetworkHosts: [...(input.buildNetworkHosts ?? [])],
  }
  const {
    operation: { id: operationId },
  } = await deps.startOperation({
    id: deps.newId("siteop"),
    siteId: site.id,
    type: "build",
    executionTargetKey: site.executionTargetKey,
    idempotencyKey: `build:${site.id}:${versionId}`,
    inputDigest: source.inputDigest,
    inputPayload: { versionId, source, build },
    leaseOwner: deps.leaseOwner,
    // An hour, matching `CloudflareSitesService.leaseMsFor`. A lease shorter
    // than the build it protects lets recovery terminate a build that is still
    // running, and the live call then fails on a lease-owner mismatch.
    leaseMs: 60 * 60 * 1000,
    version: {
      id: versionId,
      siteId: site.id,
      environmentRevisionId: environment.id,
      source,
      build,
    },
    now: deps.now(),
  })
  /**
   * One confined phase: announce it, run it, store what it printed, announce
   * the outcome, then throw on failure.
   *
   * The log row is written on both outcomes. A build that worked is exactly
   * what a broken one gets compared against, and until now the successful
   * path discarded its output entirely.
   */
  const runPhase = async (
    phase: Exclude<SiteBuildPhase, "package">,
    argv: string[],
    networkHosts: string[] | undefined
  ): Promise<void> => {
    await deps.appendPhaseEvent({
      operationId,
      leaseOwner: deps.leaseOwner,
      phase,
      outcome: "started",
      message: buildPhaseMessage(phase, argv),
      now: deps.now(),
    })
    input.signal?.throwIfAborted()
    const result = await deps.runBuild({
      argv,
      cwd: sourceDir,
      writableRoots: [sourceDir],
      readableRoots: [site.sourceRoot],
      env: environment.variables,
      networkHosts,
    })
    await deps.putBuildLog(
      buildLogRowFrom(result, {
        versionId,
        siteId: site.id,
        operationId,
        phase,
        argv,
        now: deps.now(),
      })
    )
    const error = failure(result, phase)
    await deps.appendPhaseEvent({
      operationId,
      leaseOwner: deps.leaseOwner,
      phase,
      outcome: error ? "failed" : "succeeded",
      message: error ? error.message : undefined,
      now: deps.now(),
    })
    if (error) throw error
    input.signal?.throwIfAborted()
  }

  try {
    if (manifest.build.install) {
      await runPhase("install", manifest.build.install, input.installNetworkHosts)
    }
    await runPhase("build", manifest.build.command, input.buildNetworkHosts)
    // `package` spawns nothing, so it produces events but no log row.
    const packagePhase = (outcome: "started" | "succeeded" | "failed", message?: string) =>
      deps.appendPhaseEvent({
        operationId,
        leaseOwner: deps.leaseOwner,
        phase: "package",
        outcome,
        message,
        now: deps.now(),
      })
    await packagePhase("started", buildPhaseMessage("package", undefined))
    let artifact: PackagedSiteArtifact
    try {
      const output = await collectSiteBuildOutput(site, manifest.build, files)
      const entry = output.find((file) => file.path === manifest.build.entry)
      if (entry) await assertSelfContainedWorker(entry.path, entry.bytes)
      artifact = await packageSiteArtifact({
        entry: manifest.build.entry,
        assets: manifest.build.assets,
        files: output,
      })
    } catch (error) {
      await packagePhase("failed", errorMessage(error))
      throw error
    }
    await packagePhase("succeeded", `${artifact.fileCount} files`)
    await deps.putArtifact({
      digest: artifact.digest,
      bytes: artifact.bytes,
      mediaType: "application/zip",
      fileCount: artifact.fileCount,
      now: deps.now(),
    })
    return await deps.completeOperation({
      operationId,
      leaseOwner: deps.leaseOwner,
      apply: () =>
        deps.completeVersion({ versionId, artifactDigest: artifact.digest, now: deps.now() }),
      now: deps.now(),
    })
  } catch (error) {
    // Marks the version failed in the same transaction.
    await deps.failOperation({
      operationId,
      leaseOwner: deps.leaseOwner,
      message: errorMessage(error),
      now: deps.now(),
    })
    throw error
  }
}
