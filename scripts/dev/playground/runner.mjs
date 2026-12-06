import { randomBytes } from "node:crypto"
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { execa } from "execa"
import {
  DEFAULT_CACHE_DIR,
  DEFAULT_CATALOG_PATH,
  adaptPlaywrightReport,
  computeDigest,
  inspectStorybookCatalog,
  loadCatalog,
  rebuildIndex,
  storeExecutionSnapshot,
} from "./adapters.mjs"
import { parseBoundedJson, sanitizeErrorSummary } from "./schema.mjs"

export function resolveJourneyTarget(catalog, sceneId, requestedProject = null) {
  for (const journey of catalog.journeys) {
    for (const target of journey.playwrightTargets) {
      if (target.id === sceneId || journey.id === sceneId) {
        if (requestedProject && target.project !== requestedProject) {
          throw new Error(
            `Scene "${sceneId}" is mapped to project "${target.project}", not "${requestedProject}".`
          )
        }
        return { journey, target }
      }
    }
  }
  const available = catalog.journeys.map((j) => j.id).join(", ")
  throw new Error(`Unknown playground scene "${sceneId}". Available scenes: ${available}`)
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === "EPERM"
  }
}

/**
 * Acquire a lightweight PID-checked lockfile. Automatically reclaims stale
 * locks whose owning PID is no longer alive.
 */
export function acquireLock(lockPath, metadata = {}) {
  mkdirSync(path.dirname(lockPath), { recursive: true })
  const payload = JSON.stringify({
    pid: process.pid,
    createdAt: new Date().toISOString(),
    ...metadata,
  })
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx")
      try {
        writeFileSync(fd, payload, "utf8")
      } finally {
        closeSync(fd)
      }
      return () => {
        try {
          unlinkSync(lockPath)
        } catch {
          // Ignore already removed lock
        }
      }
    } catch (error) {
      if (error?.code !== "EEXIST") throw error
      let existing = null
      try {
        existing = JSON.parse(readFileSync(lockPath, "utf8"))
      } catch {
        // Corrupt lock file — treat as stale
      }
      if (existing && isPidAlive(existing.pid)) {
        throw new Error(
          `Static build/run lock is held by active PID ${existing.pid} (${lockPath}). Wait for it to finish or stop that process.`
        )
      }
      try {
        unlinkSync(lockPath)
      } catch {
        // Concurrent reclaim
      }
    }
  }
  throw new Error(`Could not acquire lock at ${lockPath}`)
}

/** Probe whether a TCP port is currently accepting connections on loopback. */
export function isPortListening(port, host = "127.0.0.1", timeoutMs = 400) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host })
    let settled = false
    const finish = (listening) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(listening)
    }
    socket.setTimeout(timeoutMs)
    socket.once("connect", () => finish(true))
    socket.once("timeout", () => finish(false))
    socket.once("error", () => finish(false))
  })
}

async function defaultExec(cmd, args, options = {}) {
  const child = execa(cmd, args, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdio: options.stdio ?? "pipe",
    reject: false,
  })

  if (options.forwardSignals) {
    const onSigInt = () => child.kill("SIGINT")
    const onSigTerm = () => child.kill("SIGTERM")
    process.on("SIGINT", onSigInt)
    process.on("SIGTERM", onSigTerm)
    try {
      return await child
    } finally {
      process.off("SIGINT", onSigInt)
      process.off("SIGTERM", onSigTerm)
    }
  }

  return await child
}

export async function readGitContext(repoRoot, exec = defaultExec) {
  const [shaRes, statusRes] = await Promise.all([
    exec("git", ["rev-parse", "HEAD"], { cwd: repoRoot }),
    exec("git", ["status", "--porcelain"], { cwd: repoRoot }),
  ])
  const testedSha = shaRes.exitCode === 0 ? String(shaRes.stdout ?? "").trim() : ""
  const worktreeDirty =
    statusRes.exitCode === 0 ? String(statusRes.stdout ?? "").trim().length > 0 : null
  return { testedSha, worktreeDirty }
}

/**
 * Format an exact Playwright `--test-list` line for one mapped target.
 * Playwright matches `[project] › relative/spec.ts › describe › title`.
 */
export function buildTestListEntry(target) {
  return `[${target.project}] › ${target.specFileRelative} › ${target.title}`
}

export async function discoverPlaywrightTarget({
  repoRoot,
  target,
  testListPath = null,
  exec = defaultExec,
}) {
  const args = [
    "exec",
    "playwright",
    "test",
    "--config",
    target.configFile,
    "--project",
    target.project,
    "--list",
    "--reporter",
    "json",
  ]
  if (testListPath) {
    args.push("--test-list", testListPath)
  } else {
    args.push(target.file)
  }
  const result = await exec("pnpm", args, { cwd: repoRoot })
  if (result.exitCode !== 0) {
    return {
      ok: false,
      count: 0,
      error: sanitizeErrorSummary(result.stderr || result.stdout || `exit ${result.exitCode}`),
    }
  }
  try {
    const report = parseBoundedJson(String(result.stdout ?? "{}"))
    const specs = []
    const walk = (suite, trail) => {
      const nextTrail = suite?.title ? [...trail, suite.title] : trail
      for (const spec of suite?.specs ?? []) {
        for (const t of spec?.tests ?? []) {
          specs.push({
            file: spec.file ?? suite.file ?? "",
            title: [...nextTrail, spec.title].filter(Boolean).join(" › "),
            project: t.projectName ?? t.projectId ?? "",
          })
        }
      }
      for (const child of suite?.suites ?? []) walk(child, nextTrail)
    }
    for (const suite of report?.suites ?? []) walk(suite, [])
    return { ok: specs.length === 1, count: specs.length, specs }
  } catch (error) {
    return {
      ok: false,
      count: 0,
      error: sanitizeErrorSummary(error instanceof Error ? error.message : String(error)),
    }
  }
}

/**
 * Validate the static journey catalog, Storybook index (distinguishing absent
 * local cache from broken story IDs), Playwright single-target discovery, and
 * Jest file paths.
 */
export async function checkCatalog({
  repoRoot,
  catalogPath = DEFAULT_CATALOG_PATH,
  strictCache = false,
  exec = defaultExec,
}) {
  const catalog = loadCatalog(catalogPath)
  const errors = []
  const warnings = []
  const checks = []

  // 1. Storybook index check
  const sb = inspectStorybookCatalog(catalog, repoRoot)
  if (!sb.available) {
    const msg = `Storybook cache missing (${catalog.storybookIndexPath}). Run \`pnpm storybook:quality:build\` to build it.`
    if (strictCache) errors.push(msg)
    else warnings.push(msg)
    checks.push({
      kind: "storybook-index",
      status: strictCache ? "error" : "cache-missing",
      detail: msg,
    })
  } else {
    for (const [storyId, info] of Object.entries(sb.storyStatuses)) {
      if (!info.indexed) {
        errors.push(`Storybook story missing from built index: ${storyId}`)
        checks.push({
          kind: "storybook-story",
          id: storyId,
          status: "error",
          detail: "not indexed",
        })
      } else {
        checks.push({
          kind: "storybook-story",
          id: storyId,
          status: "ok",
          detail: info.qualityTagged ? "indexed (quality)" : "indexed",
        })
      }
    }
  }

  // 2. Playwright discovery & Jest file existence
  for (const journey of catalog.journeys) {
    for (const story of journey.storybookTargets) {
      if (!existsSync(path.resolve(repoRoot, story.storyFile))) {
        errors.push(`Story file not found: ${story.storyFile}`)
        checks.push({
          kind: "storybook-file",
          id: story.id,
          status: "error",
          detail: story.storyFile,
        })
      }
    }

    for (const target of journey.playwrightTargets) {
      const absSpec = path.resolve(repoRoot, target.file)
      if (!existsSync(absSpec)) {
        errors.push(`Playwright spec not found: ${target.file}`)
        checks.push({ kind: "playwright", id: target.id, status: "error", detail: "spec missing" })
        continue
      }
      const listDir = mkdtempSync(path.join(tmpdir(), "cognia-pg-check-"))
      let discovery
      try {
        const listFile = path.join(listDir, "test-list.txt")
        writeFileSync(listFile, `${buildTestListEntry(target)}\n`, "utf8")
        discovery = await discoverPlaywrightTarget({
          repoRoot,
          target,
          testListPath: listFile,
          exec,
        })
      } finally {
        rmSync(listDir, { recursive: true, force: true })
      }
      if (!discovery.ok) {
        errors.push(
          `Playwright discovery for "${target.id}" expected 1 test, found ${discovery.count}${discovery.error ? ` (${discovery.error})` : ""}`
        )
        checks.push({
          kind: "playwright",
          id: target.id,
          status: "error",
          detail: `found ${discovery.count}`,
        })
      } else {
        checks.push({
          kind: "playwright",
          id: target.id,
          status: "ok",
          detail: discovery.specs[0].title,
        })
      }
    }

    for (const jestTarget of journey.jestTargets) {
      const absJest = path.resolve(repoRoot, jestTarget.file)
      if (!existsSync(absJest)) {
        errors.push(`Jest file not found: ${jestTarget.file}`)
        checks.push({ kind: "jest", id: jestTarget.id, status: "error", detail: "file missing" })
      } else {
        checks.push({ kind: "jest", id: jestTarget.id, status: "ok", detail: jestTarget.file })
      }
    }
  }

  return {
    ok: errors.length === 0,
    catalogVersion: catalog.schemaVersion,
    journeys: catalog.journeys.length,
    checks,
    warnings,
    errors,
  }
}

/**
 * Execute one mapped scene headlessly using exact `--test-list` selection,
 * isolated per-run output directories, and automatic local index archiving.
 */
export async function runScene({
  repoRoot,
  cacheDir = path.resolve(repoRoot, DEFAULT_CACHE_DIR),
  catalogPath = DEFAULT_CATALOG_PATH,
  sceneId,
  mode = "dev",
  project = null,
  port = 3000,
  skipBuild = false,
  exec = defaultExec,
  portCheck = isPortListening,
}) {
  if (mode !== "dev" && mode !== "static") {
    throw new Error(`Unsupported run mode "${mode}". Use "dev" or "static".`)
  }
  const catalog = loadCatalog(catalogPath)
  const { target } = resolveJourneyTarget(catalog, sceneId, project)

  const execId = `local-${Date.now()}-${randomBytes(3).toString("hex")}`
  const runDir = path.join(cacheDir, "runs", execId)
  const htmlDir = path.join(runDir, "html-report")
  const resultsDir = path.join(runDir, "test-results")
  const jsonPath = path.join(runDir, "report.json")
  const testListPath = path.join(runDir, "test-list.txt")
  mkdirSync(runDir, { recursive: true })
  writeFileSync(testListPath, `${buildTestListEntry(target)}\n`, "utf8")

  // Confirm exact single-test discovery via --test-list before running
  const discovery = await discoverPlaywrightTarget({
    repoRoot,
    target,
    testListPath,
    exec,
  })
  if (!discovery.ok) {
    throw new Error(
      `Exact --test-list selection for "${sceneId}" matched ${discovery.count} test(s); expected 1.${discovery.error ? ` ${discovery.error}` : ""}`
    )
  }

  let releaseLock = null
  try {
    if (mode === "static") {
      releaseLock = acquireLock(path.join(cacheDir, "static-build.lock"), {
        sceneId,
        mode: "static",
        port,
      })
      if (await portCheck(port)) {
        throw new Error(
          `Port ${port} is already listening. Static mode refuses to reuse an existing server so evidence reflects a fresh build; stop the listener on port ${port} or pass --port <free-port>.`
        )
      }
      if (!skipBuild) {
        const buildRes = await exec("pnpm", ["test:e2e:build"], {
          cwd: repoRoot,
          stdio: "inherit",
          forwardSignals: true,
        })
        if (buildRes.exitCode !== 0) {
          throw new Error(`Static E2E build failed with exit code ${buildRes.exitCode}`)
        }
      }
    }

    const env = {
      PLAYWRIGHT_JSON_OUTPUT_NAME: jsonPath,
      PLAYWRIGHT_HTML_OUTPUT_DIR: htmlDir,
      PLAYWRIGHT_PORT: String(port),
      PLAYWRIGHT_BASE_URL: `http://localhost:${port}`,
    }
    if (mode === "static") {
      env.PLAYWRIGHT_STATIC = "1"
      env.PLAYWRIGHT_REUSE_SERVER = "0"
    }

    const pwArgs = [
      "exec",
      "playwright",
      "test",
      "--config",
      target.configFile,
      "--project",
      target.project,
      "--test-list",
      testListPath,
      "--output",
      resultsDir,
      "--add-reporter",
      "json",
    ]

    const runRes = await exec("pnpm", pwArgs, {
      cwd: repoRoot,
      env,
      stdio: "inherit",
      forwardSignals: true,
    })

    const { testedSha, worktreeDirty } = await readGitContext(repoRoot, exec)
    const executionKey = `local:product-e2e:${execId}`
    let rawReport = null
    let contentDigest = ""
    if (existsSync(jsonPath)) {
      const rawText = readFileSync(jsonPath, "utf8")
      contentDigest = computeDigest(rawText)
      rawReport = parseBoundedJson(rawText)
    }

    const conclusion =
      runRes.exitCode === 0
        ? "success"
        : runRes.exitCode === 130 || runRes.signal
          ? "cancelled"
          : "failure"

    const execution = {
      executionKey,
      origin: "local",
      source: "product-e2e",
      triggerStatus: "triggered",
      revisionVerified: Boolean(testedSha),
      revisionNote: worktreeDirty
        ? "Local run with uncommitted worktree edits"
        : "Clean local worktree",
      repository: "",
      workflowName: "local-playground",
      prNumber: null,
      prHeadSha: testedSha,
      testedSha,
      buildSha: testedSha,
      worktreeDirty,
      mode,
      runId: null,
      runAttempt: null,
      runUrl: null,
      conclusion,
      completeness: rawReport ? "complete" : "partial",
      completenessNote: rawReport
        ? `Local ${mode} run stored in ${path.relative(repoRoot, runDir)}`
        : "Playwright exited without producing JSON report",
      contentDigest,
      createdAt: new Date().toISOString(),
      expiresAt: null,
    }

    const htmlReportAvailable = existsSync(path.join(htmlDir, "index.html"))
    const adapted = rawReport
      ? adaptPlaywrightReport({
          catalog,
          rawReport,
          execution,
          reportArtifactMeta: {
            artifactName: `local:${execId}`,
            availability: "cached-local",
            htmlReport: htmlReportAvailable
              ? {
                  name: "playwright-report",
                  artifactName: `local:${execId}`,
                  localCachePath: htmlDir,
                  availability: "cached-local",
                }
              : null,
          },
          failOnFlaky: false,
        })
      : { caseResults: [], hits: 0, misses: 1 }

    storeExecutionSnapshot(cacheDir, {
      execution,
      caseResults: adapted.caseResults,
      parsedArtifacts: rawReport ? 1 : 0,
      hits: adapted.hits,
      misses: adapted.misses,
    })

    const { indexPath } = rebuildIndex({ repoRoot, cacheDir, catalogPath })

    return {
      executionKey,
      exitCode: runRes.exitCode ?? 1,
      mode,
      runDir,
      jsonPath: rawReport ? jsonPath : null,
      htmlDir: htmlReportAvailable ? htmlDir : null,
      indexPath,
      conclusion,
    }
  } finally {
    if (releaseLock) releaseLock()
  }
}

/**
 * Open Playwright interactive UI Mode (`--ui`) for one mapped scene.
 *
 * Playwright 1.65's `runUIMode` drops `--test-list`, so interactive debugging
 * explicitly scopes by verified `spec + --project + --grep` and does NOT
 * archive an execution record into `.cache/playground/index.json`.
 */
export async function debugScene({
  repoRoot,
  cacheDir = path.resolve(repoRoot, DEFAULT_CACHE_DIR),
  catalogPath = DEFAULT_CATALOG_PATH,
  sceneId,
  mode = "dev",
  project = null,
  port = 3000,
  skipBuild = false,
  exec = defaultExec,
  portCheck = isPortListening,
}) {
  if (mode !== "dev" && mode !== "static") {
    throw new Error(`Unsupported debug mode "${mode}". Use "dev" or "static".`)
  }
  const catalog = loadCatalog(catalogPath)
  const { target } = resolveJourneyTarget(catalog, sceneId, project)

  const discovery = await discoverPlaywrightTarget({ repoRoot, target, exec })
  if (!discovery.ok) {
    throw new Error(`Target discovery for "${sceneId}" expected 1 test, found ${discovery.count}.`)
  }

  let releaseLock = null
  try {
    if (mode === "static") {
      releaseLock = acquireLock(path.join(cacheDir, "static-build.lock"), {
        sceneId,
        mode: "static-debug",
        port,
      })
      if (await portCheck(port)) {
        throw new Error(
          `Port ${port} is already listening. Stop the listener or pass --port <free-port> before starting static UI Mode.`
        )
      }
      if (!skipBuild) {
        const buildRes = await exec("pnpm", ["test:e2e:build"], {
          cwd: repoRoot,
          stdio: "inherit",
          forwardSignals: true,
        })
        if (buildRes.exitCode !== 0) {
          throw new Error(`Static E2E build failed with exit code ${buildRes.exitCode}`)
        }
      }
    }

    const env = {
      PLAYWRIGHT_PORT: String(port),
      PLAYWRIGHT_BASE_URL: `http://localhost:${port}`,
    }
    if (mode === "static") {
      env.PLAYWRIGHT_STATIC = "1"
      env.PLAYWRIGHT_REUSE_SERVER = "0"
    }

    const pwArgs = [
      "exec",
      "playwright",
      "test",
      "--config",
      target.configFile,
      "--project",
      target.project,
      "--grep",
      target.grep,
      "--ui",
      target.file,
    ]

    const res = await exec("pnpm", pwArgs, {
      cwd: repoRoot,
      env,
      stdio: "inherit",
      forwardSignals: true,
    })

    return {
      exitCode: res.exitCode ?? 0,
      mode,
      targetId: target.id,
      archived: false,
    }
  } finally {
    if (releaseLock) releaseLock()
  }
}
