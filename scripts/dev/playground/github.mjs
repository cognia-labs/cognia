import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import {
  DEFAULT_CACHE_DIR,
  DEFAULT_CATALOG_PATH,
  adaptJestJUnit,
  adaptPlaywrightReport,
  adaptUntriggeredSource,
  computeDigest,
  loadCatalog,
  rebuildIndex,
  storeExecutionSnapshot,
} from "./adapters.mjs"
import { execCommand } from "./runner.mjs"
import { parseBoundedJson, sanitizeErrorSummary } from "./schema.mjs"
import { selectDefaultAttempt } from "./ui/model.mjs"

const STORYBOOK_PATH_PATTERNS = [
  /^\.storybook\//,
  /^components\//,
  /^hooks\//,
  /^lib\//,
  /^stores\//,
  /^i18n\//,
  /^app\/.*\.css$/,
  /^packages\//,
  /^sidecar\//,
  /^patches\//,
  /^pnpm-workspace\.yaml$/,
  /^postcss\.config\.mjs$/,
  /^tsconfig.*\.json$/,
  /^public\//,
  /^package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^next\.config\.ts$/,
  /^playwright.*\.config\.ts$/,
  /^scripts\/storybook\//,
  /^scripts\/build\/storybook-config\.test\.mjs$/,
  /^jest\.config\.ts$/,
  /^__mocks__\/shiki-theme-.*\.js$/,
  /^scripts\/e2e\/serve-out\.mjs$/,
  /^tests\/e2e\/storybook\//,
  /^\.github\/workflows\/storybook\.yml$/,
]

const FRONTEND_IMPACT_PATTERNS = [
  /^(?:package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig.*\.json|next\.config\.|postcss\.config\.|playwright\.)/,
  /^(?:app|components|hooks|lib|stores|types|i18n|public|packages|scripts\/build|tests\/e2e|e2e)\//,
]

export function storybookPathsTriggered(changedFiles) {
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) return null
  return changedFiles.some((file) => STORYBOOK_PATH_PATTERNS.some((re) => re.test(file)))
}

export function frontendImpactTriggered(changedFiles) {
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) return null
  return changedFiles.some((file) => FRONTEND_IMPACT_PATTERNS.some((re) => re.test(file)))
}

function mapConclusion(run) {
  if (!run) return "unknown"
  if (run.status && run.status !== "completed") return "in-progress"
  switch (run.conclusion) {
    case "success":
      return "success"
    case "failure":
    case "timed_out":
    case "startup_failure":
      return "failure"
    case "cancelled":
      return "cancelled"
    default:
      return "unknown"
  }
}

/** Regular files under `rootDir`, sorted. Symlinks are never followed, so an extracted artifact cannot reach outside it. */
function findFiles(rootDir, predicate) {
  if (!existsSync(rootDir)) return []
  const matches = []
  const stack = [rootDir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && predicate(entry.name)) matches.push(full)
    }
  }
  return matches.sort()
}

function pickLatestRun(runs, predicate) {
  const candidates = runs.filter(predicate)
  if (candidates.length === 0) return null
  return candidates.sort((a, b) => {
    const timeCmp = String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""))
    if (timeCmp !== 0) return timeCmp
    return Number(b.run_attempt ?? 1) - Number(a.run_attempt ?? 1)
  })[0]
}

function makeSourceError(source, reasonCode, message) {
  return {
    source,
    reasonCode,
    message: sanitizeErrorSummary(message, 260),
    at: new Date().toISOString(),
  }
}

/** Run read-only `gh` returning JSON with one automatic retry on transient failure. */
export async function ghJsonWithRetry(args, repoRoot, ghExec = execCommand) {
  let lastError = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await ghExec("gh", args, { cwd: repoRoot })
    if (res.exitCode === 0) return parseBoundedJson(String(res.stdout ?? "{}"))
    const msg = sanitizeErrorSummary(res.stderr || res.stdout || `gh exited ${res.exitCode}`, 240)
    const isAuth = /401|403|not logged in|authentication/i.test(msg)
    const err = new Error(msg)
    err.reasonCode = isAuth ? "unauthorized" : "api-error"
    lastError = err
    if (isAuth) break
  }
  throw lastError
}

async function downloadArtifactWithRetry({
  repoRoot,
  repository,
  runId,
  artifactName,
  destDir,
  ghExec = execCommand,
}) {
  mkdirSync(destDir, { recursive: true })
  const args = ["run", "download", String(runId), "--name", artifactName, "--dir", destDir]
  if (repository) args.push("--repo", repository)
  let lastError = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await ghExec("gh", args, { cwd: repoRoot })
    if (res.exitCode === 0) return destDir
    const msg = sanitizeErrorSummary(res.stderr || res.stdout || "download failed", 240)
    const err = new Error(`Failed to download artifact ${artifactName}: ${msg}`)
    err.reasonCode = /401|403/i.test(msg) ? "unauthorized" : "api-error"
    lastError = err
    if (err.reasonCode === "unauthorized") break
  }
  throw lastError
}

function artifactDir(cacheDir, runId, runAttempt, artifactName) {
  return path.join(cacheDir, "artifacts", `${runId}-${runAttempt}`, artifactName)
}

function runAttemptOf(run) {
  return Number(run.run_attempt ?? 1)
}

function isFresh(artifact) {
  return Boolean(artifact && !artifact.expired)
}

function artifactAvailability(artifact, localDir) {
  if (localDir) return "cached-local"
  if (!artifact) return "missing"
  return artifact.expired ? "expired" : "downloadable"
}

/** Report-artifact metadata attached to every attempt of a Playwright-shaped run. */
function reportArtifactMeta({ artifact, run, localDir, fallbackName, reportName }) {
  const base = {
    artifactId: artifact?.id ?? null,
    artifactName: artifact?.name ?? fallbackName,
    availability: artifactAvailability(artifact, localDir),
    remoteUrl: run.html_url ?? null,
    expiresAt: artifact?.expires_at ?? null,
  }
  return {
    ...base,
    htmlReport: artifact ? { ...base, name: reportName, localCachePath: localDir } : null,
  }
}

function readJsonReport(file) {
  const text = readFileSync(file, "utf8")
  return { raw: parseBoundedJson(text), digest: computeDigest(text) }
}

/**
 * Download one run artifact into the cache and `read` it. A failed download or
 * an unreadable payload becomes a source error on `errors`, and `null`.
 */
async function fetchArtifact(ctx, run, artifact, source, errors, read) {
  const destDir = artifactDir(ctx.cacheDir, run.id, runAttemptOf(run), artifact.name)
  try {
    await downloadArtifactWithRetry({
      repoRoot: ctx.repoRoot,
      repository: ctx.repository,
      runId: run.id,
      artifactName: artifact.name,
      destDir,
      ghExec: ctx.ghExec,
    })
    return read(destDir)
  } catch (err) {
    const reasonCode = err.reasonCode ?? (err instanceof SyntaxError ? "invalid-json" : "api-error")
    errors.push(makeSourceError(source, reasonCode, err.message))
    return null
  }
}

async function listRunArtifacts(ctx, run) {
  const payload = await ghJsonWithRetry(
    ["api", `repos/${ctx.repository}/actions/runs/${run.id}/artifacts?per_page=100`],
    ctx.repoRoot,
    ctx.ghExec
  )
  return Array.isArray(payload.artifacts) ? payload.artifacts : []
}

/** Fields every CI-run execution shares. */
function ciExecutionBase(ctx, run) {
  return {
    origin: "ci",
    revisionVerified: true,
    repository: ctx.repository,
    prHeadSha: ctx.headSha,
    worktreeDirty: false,
    runId: run.id,
    runAttempt: runAttemptOf(run),
    runUrl: run.html_url ?? null,
    createdAt: run.created_at ?? new Date().toISOString(),
  }
}

function storeAdapted(ctx, execution, adapted, { sourceErrors = [], parsedArtifacts }) {
  storeExecutionSnapshot(ctx.cacheDir, {
    execution,
    caseResults: adapted.caseResults,
    sourceErrors,
    parsedArtifacts,
    hits: adapted.hits,
    misses: adapted.misses,
  })
  return execution.executionKey
}

/** A source whose workflow never ran for this head SHA: placeholders that say why. */
function storeUntriggered(
  ctx,
  { source, workflowName, mode, triggerStatus, revisionNote, completenessNote }
) {
  const keyPrefix = ctx.prNumber
    ? `pr-${ctx.prNumber}:${ctx.headSha.slice(0, 12)}`
    : ctx.headSha.slice(0, 12)
  const execution = {
    executionKey: `ci:${source}:${keyPrefix}`,
    origin: "ci",
    source,
    triggerStatus,
    revisionVerified: true,
    revisionNote,
    repository: ctx.repository,
    workflowName,
    prNumber: ctx.prNumber,
    prHeadSha: ctx.headSha,
    testedSha: ctx.headSha,
    buildSha: "",
    worktreeDirty: false,
    mode,
    runId: null,
    runAttempt: null,
    runUrl: ctx.prUrl,
    conclusion: triggerStatus === "path-filtered" ? "not-triggered" : "unknown",
    completeness: "empty",
    completenessNote,
    contentDigest: "",
    createdAt: new Date().toISOString(),
    expiresAt: null,
  }
  return storeAdapted(ctx, execution, adaptUntriggeredSource({ catalog: ctx.catalog, execution }), {
    parsedArtifacts: 0,
  })
}

async function collectProductE2e(ctx, run, artifacts) {
  const source = "product-e2e"
  const jsonArt = artifacts.find((a) => a.name === "playwright-json")
  const htmlArt = artifacts.find((a) => a.name === "playwright-report")
  const manifestArt = artifacts.find((a) => a.name === "playground-manifest-product-e2e")
  const errors = []

  const manifest = isFresh(manifestArt)
    ? await fetchArtifact(ctx, run, manifestArt, source, errors, (dir) => {
        const file = findFiles(dir, (name) => name.endsWith(".json"))[0]
        return file ? parseBoundedJson(readFileSync(file, "utf8")) : null
      })
    : null
  const localHtmlDir =
    ctx.withReports && isFresh(htmlArt)
      ? await fetchArtifact(ctx, run, htmlArt, source, errors, (dir) =>
          existsSync(path.join(dir, "index.html")) ? dir : null
        )
      : null
  let report = null
  if (isFresh(jsonArt)) {
    report = await fetchArtifact(ctx, run, jsonArt, source, errors, (dir) => {
      const file = findFiles(dir, (name) => name.endsWith(".json"))[0]
      return file ? readJsonReport(file) : null
    })
  } else if (jsonArt?.expired) {
    errors.push(
      makeSourceError(source, "expired", "playwright-json artifact expired (14-day retention).")
    )
  }

  const completed = run.status === "completed"
  const pathFiltered = !jsonArt && completed && frontendImpactTriggered(ctx.changedFiles) === false
  const buildSha = typeof manifest?.buildSha === "string" ? manifest.buildSha.trim() : ""
  const verified =
    report &&
    manifest?.source === source &&
    manifest.completeness === "complete" &&
    buildSha !== "" &&
    buildSha === manifest.testedSha &&
    Number.isInteger(manifest.expectedShardCount) &&
    manifest.expectedShardCount > 0 &&
    manifest.presentShardCount === manifest.expectedShardCount
  let completeness = report ? "complete" : "empty"
  let completenessNote = report
    ? "Loaded merged playwright-json from CI/CD Pipeline."
    : pathFiltered
      ? "Frontend E2E was skipped by change impact filter."
      : jsonArt?.expired
        ? "playwright-json expired; inspect original CI run."
        : "playwright-json not available yet for this run."
  let revisionNote = "Associated by head SHA (this run has no shard manifest)."
  if (verified) {
    revisionNote = `Shard manifest verified buildSha=${buildSha.slice(0, 12)} (${manifest.presentShardCount}/${manifest.expectedShardCount} shards).`
    completenessNote = manifest.completenessNote || revisionNote
  } else if (manifestArt) {
    revisionNote = "E2E build unverified. The report or shard manifest is incomplete."
    if (report) {
      completeness = manifest?.completeness === "empty" ? "empty" : "partial"
      completenessNote =
        manifest?.completeness === completeness && manifest.completenessNote
          ? manifest.completenessNote
          : revisionNote
    }
  }
  const execution = {
    ...ciExecutionBase(ctx, run),
    executionKey: `ci:${source}:${run.id}:${runAttemptOf(run)}`,
    source,
    triggerStatus: !completed
      ? "in-progress"
      : pathFiltered
        ? "path-filtered"
        : jsonArt
          ? "triggered"
          : "missing",
    revisionNote,
    workflowName: run.name ?? "CI/CD Pipeline",
    prNumber: ctx.prNumber ?? manifest?.prNumber ?? null,
    testedSha: manifest?.testedSha || run.head_sha || ctx.headSha,
    buildSha,
    mode: "ci-static",
    conclusion: pathFiltered ? "not-triggered" : mapConclusion(run),
    completeness,
    completenessNote,
    contentDigest: report?.digest ?? "",
    expiresAt: jsonArt?.expires_at ?? null,
  }

  const adapted = report
    ? adaptPlaywrightReport({
        catalog: ctx.catalog,
        rawReport: report.raw,
        execution,
        reportArtifactMeta: reportArtifactMeta({
          artifact: htmlArt,
          run,
          localDir: localHtmlDir,
          fallbackName: "playwright-report",
          reportName: "playwright-report",
        }),
        failOnFlaky: true,
      })
    : adaptUntriggeredSource({ catalog: ctx.catalog, execution })
  return storeAdapted(ctx, execution, adapted, {
    sourceErrors: errors,
    parsedArtifacts: (report ? 1 : 0) + (manifest ? 1 : 0),
  })
}

async function collectJest(ctx, run, artifacts) {
  const source = "jest"
  const shards = artifacts.filter((a) => /^jest-shard-\d+$/.test(a.name))
  const errors = []
  const xmlDocs = []
  let missingShard = false
  for (const shard of shards) {
    if (shard.expired) {
      missingShard = true
      errors.push(makeSourceError(source, "expired", `${shard.name} expired (7-day retention).`))
      continue
    }
    const docs = await fetchArtifact(ctx, run, shard, source, errors, (dir) =>
      findFiles(dir, (name) => name.endsWith(".xml")).map((file) => readFileSync(file, "utf8"))
    )
    if (docs) xmlDocs.push(...docs)
    else missingShard = true
  }

  const execution = {
    ...ciExecutionBase(ctx, run),
    executionKey: `ci:${source}:${run.id}:${runAttemptOf(run)}`,
    source,
    triggerStatus:
      run.status !== "completed"
        ? "in-progress"
        : shards.length > 0
          ? "triggered"
          : "path-filtered",
    revisionNote: "PR Jest runs incrementally via jest-plan (7-day shard retention).",
    workflowName: run.name ?? "CI/CD Pipeline",
    prNumber: ctx.prNumber,
    testedSha: run.head_sha || ctx.headSha,
    buildSha: "",
    mode: "jest-ci",
    conclusion: shards.length > 0 ? mapConclusion(run) : "not-triggered",
    completeness: xmlDocs.length === 0 ? "empty" : missingShard ? "partial" : "complete",
    completenessNote:
      xmlDocs.length > 0
        ? `Loaded ${xmlDocs.length} Jest JUnit XML shard document(s).`
        : "No Jest JUnit shard XMLs available for this run.",
    contentDigest: xmlDocs.length > 0 ? computeDigest(xmlDocs.join("\n")) : "",
    expiresAt: shards[0]?.expires_at ?? null,
  }
  const adapted =
    xmlDocs.length > 0
      ? adaptJestJUnit({ catalog: ctx.catalog, xmlDocuments: xmlDocs, execution })
      : adaptUntriggeredSource({ catalog: ctx.catalog, execution })
  return storeAdapted(ctx, execution, adapted, {
    sourceErrors: errors,
    parsedArtifacts: xmlDocs.length,
  })
}

async function collectStorybook(ctx, run, artifacts) {
  const source = "storybook"
  const artifact = artifacts.find((a) => a.name === "storybook-quality")
  const errors = []
  let bundle = null
  if (isFresh(artifact)) {
    bundle = await fetchArtifact(ctx, run, artifact, source, errors, (dir) => {
      const resultsFile =
        findFiles(dir, (name) => name === "results.json")[0] ??
        findFiles(dir, (name) => name.endsWith(".json") && name !== "playground-manifest.json")[0]
      const manifestFile = findFiles(dir, (name) => name === "playground-manifest.json")[0]
      const htmlIndex = findFiles(dir, (name) => name === "index.html")[0]
      return {
        report: resultsFile ? readJsonReport(resultsFile) : null,
        manifest: manifestFile ? parseBoundedJson(readFileSync(manifestFile, "utf8")) : null,
        htmlDir: htmlIndex ? path.dirname(htmlIndex) : null,
      }
    })
  } else if (artifact?.expired) {
    errors.push(
      makeSourceError(source, "expired", "storybook-quality artifact expired (7-day retention).")
    )
  }
  const { report = null, manifest = null, htmlDir = null } = bundle ?? {}

  const execution = {
    ...ciExecutionBase(ctx, run),
    executionKey: `ci:${source}:${run.id}:${runAttemptOf(run)}`,
    source,
    triggerStatus: run.status !== "completed" ? "in-progress" : "triggered",
    revisionNote: manifest
      ? `Storybook manifest verified (${manifest.storySelectionCount} selected story files).`
      : "Storybook quality suite (macos-26, retries: 0, 7-day retention).",
    workflowName: run.name ?? "Storybook",
    prNumber: ctx.prNumber ?? manifest?.prNumber ?? null,
    testedSha: manifest?.testedSha || run.head_sha || ctx.headSha,
    buildSha: manifest?.buildSha || "",
    mode: "storybook-quality",
    conclusion: mapConclusion(run),
    completeness: report ? "complete" : "empty",
    completenessNote:
      manifest?.completenessNote ||
      (report
        ? "Loaded storybook-quality results.json."
        : artifact?.expired
          ? "storybook-quality expired."
          : "storybook-quality artifact unavailable."),
    contentDigest: report?.digest ?? "",
    expiresAt: artifact?.expires_at ?? null,
  }
  const adapted = report
    ? adaptPlaywrightReport({
        catalog: ctx.catalog,
        rawReport: report.raw,
        execution,
        reportArtifactMeta: reportArtifactMeta({
          artifact,
          run,
          localDir: htmlDir,
          fallbackName: "storybook-quality",
          reportName: "storybook-playwright-report",
        }),
        failOnFlaky: true,
      })
    : adaptUntriggeredSource({ catalog: ctx.catalog, execution })
  return storeAdapted(ctx, execution, adapted, {
    sourceErrors: errors,
    parsedArtifacts: (report ? 1 : 0) + (manifest ? 1 : 0),
  })
}

/**
 * Shared CI evidence collector reused by both `pnpm playground pull --pr` and
 * `scripts/ci/report/playground-aggregate.mjs` (`.github/workflows/report.yml`).
 */
export async function collectCiEvidence({
  repoRoot,
  cacheDir = path.resolve(repoRoot, DEFAULT_CACHE_DIR),
  catalogPath = DEFAULT_CATALOG_PATH,
  repository,
  headSha,
  prNumber = null,
  prUrl = null,
  changedFiles = [],
  withReports = false,
  ghExec = execCommand,
}) {
  const ctx = {
    repoRoot,
    cacheDir,
    catalog: loadCatalog(catalogPath),
    repository,
    headSha,
    prNumber: prNumber ? Number(prNumber) : null,
    prUrl: prUrl ?? null,
    changedFiles,
    withReports,
    ghExec,
  }
  const runsPayload = await ghJsonWithRetry(
    [
      "api",
      `repos/${repository}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=100`,
    ],
    repoRoot,
    ghExec
  )
  const runs = Array.isArray(runsPayload.workflow_runs) ? runsPayload.workflow_runs : []
  const ciRun = pickLatestRun(
    runs,
    (r) => r.name === "CI/CD Pipeline" || String(r.path ?? "").endsWith("/ci.yml")
  )
  const sbRun = pickLatestRun(
    runs,
    (r) => r.name === "Storybook" || String(r.path ?? "").endsWith("/storybook.yml")
  )

  const executionKeys = []

  if (ciRun) {
    const artifacts = await listRunArtifacts(ctx, ciRun)
    executionKeys.push(await collectProductE2e(ctx, ciRun, artifacts))
    executionKeys.push(await collectJest(ctx, ciRun, artifacts))
  } else {
    const triggerStatus =
      frontendImpactTriggered(changedFiles) === false ? "path-filtered" : "missing"
    executionKeys.push(
      storeUntriggered(ctx, {
        source: "product-e2e",
        workflowName: "CI/CD Pipeline",
        mode: "ci-static",
        triggerStatus,
        revisionNote: "Associated by head SHA (no CI/CD Pipeline run found).",
        completenessNote:
          triggerStatus === "path-filtered"
            ? "Changed files did not trigger frontend E2E impact."
            : "No CI/CD Pipeline run found for this head SHA.",
      })
    )
  }

  if (sbRun) {
    executionKeys.push(await collectStorybook(ctx, sbRun, await listRunArtifacts(ctx, sbRun)))
  } else {
    const triggerStatus =
      storybookPathsTriggered(changedFiles) === false ? "path-filtered" : "missing"
    executionKeys.push(
      storeUntriggered(ctx, {
        source: "storybook",
        workflowName: "Storybook",
        mode: "storybook-quality",
        triggerStatus,
        revisionNote:
          triggerStatus === "path-filtered"
            ? "Storybook workflow did not trigger because PR paths did not match .github/workflows/storybook.yml."
            : "No Storybook workflow run found for this head SHA.",
        completenessNote:
          triggerStatus === "path-filtered"
            ? "Path filter skipped Storybook (e.g. changes only under app/**/*.tsx or tests/e2e/web/**)."
            : "Storybook run missing or pending for this revision.",
      })
    )
  }

  const { index, indexPath } = rebuildIndex({ repoRoot, cacheDir, catalogPath })
  return { executionKeys, index, indexPath }
}

/** Pull CI evidence for a PR via the local authenticated `gh` CLI. */
export async function pullPrEvidence({
  repoRoot,
  cacheDir = path.resolve(repoRoot, DEFAULT_CACHE_DIR),
  catalogPath = DEFAULT_CATALOG_PATH,
  pr,
  sha = null,
  withReports = false,
  repository = null,
  ghExec = execCommand,
}) {
  const prNumber = Number(pr)
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid PR number: ${pr}`)
  }

  const repoArgs = repository ? ["--repo", repository] : []
  const repoInfo = repository
    ? { nameWithOwner: repository }
    : await ghJsonWithRetry(["repo", "view", "--json", "nameWithOwner"], repoRoot, ghExec)
  const repoSlug = repoInfo.nameWithOwner

  const prInfo = await ghJsonWithRetry(
    ["pr", "view", String(prNumber), ...repoArgs, "--json", "number,headRefOid,url,files"],
    repoRoot,
    ghExec
  )
  const targetSha = sha || prInfo.headRefOid
  const changedFiles = Array.isArray(prInfo.files)
    ? prInfo.files.map((f) => String(f.path ?? ""))
    : []

  const { executionKeys, index, indexPath } = await collectCiEvidence({
    repoRoot,
    cacheDir,
    catalogPath,
    repository: repoSlug,
    headSha: targetSha,
    prNumber,
    prUrl: prInfo.url ?? null,
    changedFiles,
    withReports,
    ghExec,
  })

  return {
    repository: repoSlug,
    prNumber,
    prHeadSha: targetSha,
    executions: executionKeys,
    indexPath,
    stats: index.stats,
  }
}

/** Offline / fallback manual import for user-downloaded reports. */
export function importReport({
  repoRoot,
  cacheDir = path.resolve(repoRoot, DEFAULT_CACHE_DIR),
  catalogPath = DEFAULT_CATALOG_PATH,
  source,
  reportPath,
  metadataPath = null,
}) {
  if (!["product-e2e", "storybook", "jest"].includes(source)) {
    throw new Error(`Invalid import source "${source}". Use product-e2e, storybook, or jest.`)
  }
  const absReport = path.resolve(repoRoot, reportPath)
  if (!existsSync(absReport)) {
    throw new Error(`Report file or directory not found: ${reportPath}`)
  }

  let metadata = {}
  if (metadataPath) {
    const absMeta = path.resolve(repoRoot, metadataPath)
    if (!existsSync(absMeta)) throw new Error(`Metadata file not found: ${metadataPath}`)
    metadata = parseBoundedJson(readFileSync(absMeta, "utf8"))
  }

  const catalog = loadCatalog(catalogPath)
  const testedSha = String(metadata.testedSha ?? metadata.sha ?? "")
  const revisionVerified = Boolean(testedSha)
  const runId = Number.isInteger(metadata.runId) ? metadata.runId : null
  const runAttempt = Number.isInteger(metadata.runAttempt) ? metadata.runAttempt : null

  let rawContent = ""
  let xmlDocuments = []
  let rawJson = null
  if (source === "jest") {
    const files = statSync(absReport).isDirectory()
      ? findFiles(absReport, (name) => name.endsWith(".xml"))
      : [absReport]
    if (files.length === 0) throw new Error(`No JUnit .xml files found under ${reportPath}`)
    xmlDocuments = files.map((f) => readFileSync(f, "utf8"))
    rawContent = xmlDocuments.join("\n")
  } else {
    rawContent = readFileSync(absReport, "utf8")
    rawJson = parseBoundedJson(rawContent)
  }

  const digest = computeDigest(rawContent)
  const executionKey =
    runId && runAttempt
      ? `import:${source}:${runId}:${runAttempt}`
      : `import:${source}:${digest.replace("sha256:", "")}`

  const execution = {
    executionKey,
    origin: "import",
    source,
    triggerStatus: "triggered",
    revisionVerified,
    revisionNote: revisionVerified
      ? "Imported with user-provided run metadata."
      : "Revision unverified (no metadata SHA provided); displayed standalone.",
    repository: String(metadata.repository ?? ""),
    workflowName: String(metadata.workflowName ?? "manual-import"),
    prNumber: Number.isInteger(metadata.prNumber) ? metadata.prNumber : null,
    prHeadSha: String(metadata.prHeadSha ?? testedSha),
    testedSha,
    buildSha: String(metadata.buildSha ?? ""),
    worktreeDirty: null,
    mode:
      source === "storybook" ? "storybook-quality" : source === "jest" ? "jest-ci" : "ci-static",
    runId,
    runAttempt,
    runUrl: typeof metadata.runUrl === "string" ? metadata.runUrl : null,
    conclusion: ["success", "failure", "cancelled", "partial"].includes(metadata.conclusion)
      ? metadata.conclusion
      : "unknown",
    completeness: "complete",
    completenessNote: `Manually imported from ${path.basename(absReport)}`,
    contentDigest: digest,
    createdAt:
      typeof metadata.createdAt === "string" ? metadata.createdAt : new Date().toISOString(),
    expiresAt: typeof metadata.expiresAt === "string" ? metadata.expiresAt : null,
  }

  const adapted =
    source === "jest"
      ? adaptJestJUnit({ catalog, xmlDocuments, execution })
      : adaptPlaywrightReport({
          catalog,
          rawReport: rawJson,
          execution,
          reportArtifactMeta: null,
          failOnFlaky: true,
        })

  storeExecutionSnapshot(cacheDir, {
    execution,
    caseResults: adapted.caseResults,
    parsedArtifacts: source === "jest" ? xmlDocuments.length : 1,
    hits: adapted.hits,
    misses: adapted.misses,
  })

  const { index, indexPath } = rebuildIndex({ repoRoot, cacheDir, catalogPath })
  return {
    executionKey,
    revisionVerified,
    hits: adapted.hits,
    misses: adapted.misses,
    indexPath,
    stats: index.stats,
  }
}

async function launchViewer({ viewer, targetPath, caseResult, attempt, dryRun, exec, repoRoot }) {
  const args = ["exec", "playwright", viewer, targetPath]
  if (!dryRun) await exec("pnpm", args, { cwd: repoRoot, stdio: "inherit" })
  const anchor =
    viewer === "show-report" && caseResult.testId ? ` — anchor #?testId=${caseResult.testId}` : ""
  return {
    viewer,
    targetPath,
    retryIndex: attempt.retryIndex,
    testId: caseResult.testId || null,
    command: `pnpm ${args.join(" ")}`,
    lookupHint: `${caseResult.project} › ${caseResult.title} (retry #${attempt.retryIndex})${anchor}`,
  }
}

/** Resolve a trace ZIP or HTML report (downloading lazily via `gh`) and open the Playwright viewer. */
export async function openTrace({
  repoRoot,
  cacheDir = path.resolve(repoRoot, DEFAULT_CACHE_DIR),
  catalogPath = DEFAULT_CATALOG_PATH,
  executionKey,
  caseId,
  retry = null,
  project = null,
  dryRun = false,
  ghExec = execCommand,
  exec = execCommand,
}) {
  const indexPath = path.join(cacheDir, "index.json")
  const index = existsSync(indexPath)
    ? parseBoundedJson(readFileSync(indexPath, "utf8"))
    : rebuildIndex({ repoRoot, cacheDir, catalogPath }).index

  const execution = index.executions.find((e) => e.executionKey === executionKey)
  if (!execution) throw new Error(`Execution not found in local index: ${executionKey}`)

  const caseResult = index.caseResults.find(
    (c) =>
      c.executionKey === executionKey &&
      (c.targetId === caseId || c.journeyId === caseId) &&
      (!project || c.project === project)
  )
  if (!caseResult) {
    throw new Error(`Case "${caseId}" not found under execution "${executionKey}".`)
  }
  const attempt = selectDefaultAttempt(caseResult, retry)
  if (!attempt) {
    throw new Error(
      retry === null
        ? `No recorded attempts for "${caseId}" in "${executionKey}".`
        : `Retry #${retry} was not recorded for "${caseId}" in "${executionKey}".`
    )
  }
  const launch = (viewer, targetPath) =>
    launchViewer({ viewer, targetPath, caseResult, attempt, dryRun, exec, repoRoot })

  const traceArtifact = attempt.artifacts.find((a) => a.kind === "trace")
  if (traceArtifact?.localCachePath && existsSync(traceArtifact.localCachePath)) {
    return launch("show-trace", traceArtifact.localCachePath)
  }

  const htmlArtifact = attempt.artifacts.find((a) => a.kind === "html-report")
  let htmlDir =
    htmlArtifact?.localCachePath && existsSync(path.join(htmlArtifact.localCachePath, "index.html"))
      ? htmlArtifact.localCachePath
      : null

  const downloadable = traceArtifact ?? htmlArtifact
  if (!htmlDir && downloadable?.availability === "downloadable" && execution.runId) {
    const artifactName = downloadable.artifactName || "playwright-report"
    const destDir = artifactDir(cacheDir, execution.runId, execution.runAttempt ?? 1, artifactName)
    if (findFiles(destDir, (name) => name === "index.html").length === 0) {
      await downloadArtifactWithRetry({
        repoRoot,
        repository: execution.repository || null,
        runId: execution.runId,
        artifactName,
        destDir,
        ghExec,
      })
    }
    const foundIndex = findFiles(destDir, (name) => name === "index.html")[0]
    if (foundIndex) htmlDir = path.dirname(foundIndex)

    const zips = findFiles(destDir, (name) => name.endsWith(".zip") && name.includes("trace"))
    if (zips.length === 1) return launch("show-trace", zips[0])
  }

  if (htmlDir) return launch("show-report", htmlDir)

  const reason =
    downloadable?.availability === "expired"
      ? "Artifact has expired."
      : attempt.hasTrace
        ? "Trace artifact is unavailable locally and has no downloadable CI run ID."
        : "This attempt did not retain a trace attachment."
  throw new Error(`${reason}${execution.runUrl ? ` Original run: ${execution.runUrl}` : ""}`)
}
