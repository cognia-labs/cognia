import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { execa } from "execa"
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
import { assertContainedPath, parseBoundedJson, sanitizeErrorSummary } from "./schema.mjs"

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

async function defaultExec(cmd, args, options = {}) {
  return await execa(cmd, args, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdio: options.stdio ?? "pipe",
    reject: false,
  })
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

function findFilesRecursive(rootDir, predicate) {
  if (!existsSync(rootDir)) return []
  const matches = []
  const stack = [rootDir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      assertContainedPath(rootDir, path.relative(rootDir, full))
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && predicate(entry.name, full)) matches.push(full)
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

async function ghJson(args, repoRoot, ghExec) {
  const res = await ghExec("gh", args, { cwd: repoRoot })
  if (res.exitCode !== 0) {
    const msg = sanitizeErrorSummary(res.stderr || res.stdout || `gh exited ${res.exitCode}`, 240)
    const code = /401|403|not logged in|authentication/i.test(msg) ? "unauthorized" : "api-error"
    const err = new Error(msg)
    err.reasonCode = code
    throw err
  }
  return parseBoundedJson(String(res.stdout ?? "{}"))
}

async function downloadArtifactViaGh({
  repoRoot,
  repository,
  runId,
  artifactName,
  destDir,
  ghExec,
}) {
  mkdirSync(destDir, { recursive: true })
  const args = ["run", "download", String(runId), "--name", artifactName, "--dir", destDir]
  if (repository) args.push("--repo", repository)
  const res = await ghExec("gh", args, { cwd: repoRoot })
  if (res.exitCode !== 0) {
    const msg = sanitizeErrorSummary(res.stderr || res.stdout || `download failed`, 240)
    const err = new Error(`Failed to download artifact ${artifactName}: ${msg}`)
    err.reasonCode = /401|403/i.test(msg) ? "unauthorized" : "api-error"
    throw err
  }
  return destDir
}

/**
 * Pull CI evidence for a PR (both `CI/CD Pipeline` and `Storybook`) via local
 * authenticated `gh` CLI without requiring any CI workflow changes.
 */
export async function pullPrEvidence({
  repoRoot,
  cacheDir = path.resolve(repoRoot, DEFAULT_CACHE_DIR),
  catalogPath = DEFAULT_CATALOG_PATH,
  pr,
  sha = null,
  withReports = false,
  repository = null,
  ghExec = defaultExec,
}) {
  const prNumber = Number(pr)
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid PR number: ${pr}`)
  }

  const catalog = loadCatalog(catalogPath)
  const repoArgs = repository ? ["--repo", repository] : []
  const repoInfo = repository
    ? { nameWithOwner: repository }
    : await ghJson(["repo", "view", "--json", "nameWithOwner"], repoRoot, ghExec)
  const repoSlug = repoInfo.nameWithOwner

  const prInfo = await ghJson(
    ["pr", "view", String(prNumber), ...repoArgs, "--json", "number,headRefOid,url,files"],
    repoRoot,
    ghExec
  )
  const targetSha = sha || prInfo.headRefOid
  const changedFiles = Array.isArray(prInfo.files)
    ? prInfo.files.map((f) => String(f.path ?? ""))
    : []
  const runsPayload = await ghJson(
    [
      "api",
      `repos/${repoSlug}/actions/runs?head_sha=${encodeURIComponent(targetSha)}&per_page=100`,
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

  const summary = {
    repository: repoSlug,
    prNumber,
    prHeadSha: targetSha,
    executions: [],
    warnings: [],
  }

  // ── 1. CI/CD Pipeline → Product E2E + Jest ────────────────────────────────
  if (!ciRun) {
    const triggered = frontendImpactTriggered(changedFiles)
    const triggerStatus = triggered === false ? "path-filtered" : "missing"
    const execObj = {
      executionKey: `ci:product-e2e:pr-${prNumber}:${targetSha.slice(0, 12)}`,
      origin: "ci",
      source: "product-e2e",
      triggerStatus,
      revisionVerified: true,
      revisionNote: "Associated by PR head SHA (no CI/CD Pipeline run found)",
      repository: repoSlug,
      workflowName: "CI/CD Pipeline",
      prNumber,
      prHeadSha: targetSha,
      testedSha: targetSha,
      buildSha: "",
      worktreeDirty: false,
      mode: "ci-static",
      runId: null,
      runAttempt: null,
      runUrl: prInfo.url ?? null,
      conclusion: triggerStatus === "path-filtered" ? "not-triggered" : "unknown",
      completeness: "empty",
      completenessNote:
        triggerStatus === "path-filtered"
          ? "Changed files did not trigger frontend E2E impact."
          : "No CI/CD Pipeline run found for this PR head SHA.",
      contentDigest: "",
      createdAt: new Date().toISOString(),
      expiresAt: null,
    }
    const adapted = adaptUntriggeredSource({ catalog, execution: execObj })
    storeExecutionSnapshot(cacheDir, {
      execution: execObj,
      caseResults: adapted.caseResults,
      parsedArtifacts: 0,
      hits: 0,
      misses: adapted.misses,
    })
    summary.executions.push(execObj.executionKey)
  } else {
    const attempt = Number(ciRun.run_attempt ?? 1)
    const artifactsPayload = await ghJson(
      ["api", `repos/${repoSlug}/actions/runs/${ciRun.id}/artifacts?per_page=100`],
      repoRoot,
      ghExec
    )
    const artifacts = Array.isArray(artifactsPayload.artifacts) ? artifactsPayload.artifacts : []
    const pwJsonArt = artifacts.find((a) => a.name === "playwright-json")
    const pwHtmlArt = artifacts.find((a) => a.name === "playwright-report")
    const manifestArt = artifacts.find((a) => a.name === "playground-manifest-product-e2e")
    const jestShardArts = artifacts.filter((a) => /^jest-shard-\d+$/.test(a.name))

    // Product E2E
    const e2eKey = `ci:product-e2e:${ciRun.id}:${attempt}`
    const e2eErrors = []
    let e2eRaw = null
    let e2eDigest = ""
    let localHtmlDir = null
    let e2eManifest = null

    if (manifestArt && !manifestArt.expired) {
      const mDest = path.join(cacheDir, "artifacts", `${ciRun.id}-${attempt}`, "manifest-e2e")
      try {
        await downloadArtifactViaGh({
          repoRoot,
          repository: repoSlug,
          runId: ciRun.id,
          artifactName: manifestArt.name,
          destDir: mDest,
          ghExec,
        })
        const mFiles = findFilesRecursive(mDest, (name) => name.endsWith(".json"))
        if (mFiles[0]) e2eManifest = parseBoundedJson(readFileSync(mFiles[0], "utf8"))
      } catch (err) {
        e2eErrors.push({
          source: "product-e2e",
          reasonCode: err.reasonCode ?? "api-error",
          message: sanitizeErrorSummary(err.message, 260),
          at: new Date().toISOString(),
        })
      }
    }

    if (pwHtmlArt && !pwHtmlArt.expired && withReports) {
      const dest = path.join(cacheDir, "artifacts", `${ciRun.id}-${attempt}`, "playwright-report")
      try {
        await downloadArtifactViaGh({
          repoRoot,
          repository: repoSlug,
          runId: ciRun.id,
          artifactName: "playwright-report",
          destDir: dest,
          ghExec,
        })
        if (existsSync(path.join(dest, "index.html"))) localHtmlDir = dest
      } catch (err) {
        e2eErrors.push({
          source: "product-e2e",
          reasonCode: err.reasonCode ?? "api-error",
          message: sanitizeErrorSummary(err.message, 260),
          at: new Date().toISOString(),
        })
      }
    }

    if (pwJsonArt && !pwJsonArt.expired) {
      const dest = path.join(cacheDir, "artifacts", `${ciRun.id}-${attempt}`, "playwright-json")
      try {
        await downloadArtifactViaGh({
          repoRoot,
          repository: repoSlug,
          runId: ciRun.id,
          artifactName: "playwright-json",
          destDir: dest,
          ghExec,
        })
        const jsonFiles = findFilesRecursive(dest, (name) => name.endsWith(".json"))
        if (jsonFiles.length > 0) {
          const text = readFileSync(jsonFiles[0], "utf8")
          e2eDigest = computeDigest(text)
          e2eRaw = parseBoundedJson(text)
        }
      } catch (err) {
        e2eErrors.push({
          source: "product-e2e",
          reasonCode: err.reasonCode ?? "api-error",
          message: sanitizeErrorSummary(err.message, 260),
          at: new Date().toISOString(),
        })
      }
    } else if (pwJsonArt?.expired) {
      e2eErrors.push({
        source: "product-e2e",
        reasonCode: "expired",
        message: "playwright-json artifact has expired (14-day retention).",
        at: new Date().toISOString(),
      })
    }

    const e2ePathFiltered =
      !pwJsonArt && ciRun.status === "completed" && frontendImpactTriggered(changedFiles) === false
    const e2eExecution = {
      executionKey: e2eKey,
      origin: "ci",
      source: "product-e2e",
      triggerStatus:
        ciRun.status !== "completed"
          ? "in-progress"
          : e2ePathFiltered
            ? "path-filtered"
            : pwJsonArt
              ? "triggered"
              : "missing",
      revisionVerified: true,
      revisionNote: e2eManifest
        ? `P2 manifest verified buildSha=${String(e2eManifest.buildSha || "").slice(0, 12)} (${e2eManifest.presentShardCount}/${e2eManifest.expectedShardCount} shards).`
        : "Associated by PR head SHA via gh (no P2 manifest in this run).",
      repository: repoSlug,
      workflowName: ciRun.name ?? "CI/CD Pipeline",
      prNumber,
      prHeadSha: targetSha,
      testedSha: e2eManifest?.testedSha || ciRun.head_sha || targetSha,
      buildSha: e2eManifest?.buildSha || "",
      worktreeDirty: false,
      mode: "ci-static",
      runId: ciRun.id,
      runAttempt: attempt,
      runUrl: ciRun.html_url ?? null,
      conclusion: e2ePathFiltered ? "not-triggered" : mapConclusion(ciRun),
      completeness: e2eManifest?.completeness || (e2eRaw ? "complete" : "empty"),
      completenessNote: e2eManifest?.completenessNote
        ? e2eManifest.completenessNote
        : e2eRaw
          ? "Loaded merged playwright-json from CI/CD Pipeline."
          : e2ePathFiltered
            ? "Frontend E2E was skipped by change impact filter."
            : pwJsonArt?.expired
              ? "playwright-json expired; inspect original CI run."
              : "playwright-json not available yet for this run.",
      contentDigest: e2eDigest,
      createdAt: ciRun.created_at ?? new Date().toISOString(),
      expiresAt: pwJsonArt?.expires_at ?? null,
    }

    const reportAvailability = localHtmlDir
      ? "cached-local"
      : pwHtmlArt
        ? pwHtmlArt.expired
          ? "expired"
          : "downloadable"
        : "missing"

    const e2eAdapted = e2eRaw
      ? adaptPlaywrightReport({
          catalog,
          rawReport: e2eRaw,
          execution: e2eExecution,
          reportArtifactMeta: {
            artifactId: pwHtmlArt?.id ?? null,
            artifactName: pwHtmlArt?.name ?? "playwright-report",
            availability: reportAvailability,
            remoteUrl: ciRun.html_url ?? null,
            expiresAt: pwHtmlArt?.expires_at ?? null,
            htmlReport: pwHtmlArt
              ? {
                  name: "playwright-report",
                  artifactId: pwHtmlArt.id,
                  artifactName: pwHtmlArt.name,
                  localCachePath: localHtmlDir,
                  remoteUrl: ciRun.html_url ?? null,
                  availability: reportAvailability,
                  expiresAt: pwHtmlArt.expires_at ?? null,
                }
              : null,
          },
          failOnFlaky: true,
        })
      : adaptUntriggeredSource({ catalog, execution: e2eExecution })

    storeExecutionSnapshot(cacheDir, {
      execution: e2eExecution,
      caseResults: e2eAdapted.caseResults,
      sourceErrors: e2eErrors,
      parsedArtifacts: e2eRaw ? 1 : 0,
      hits: e2eAdapted.hits,
      misses: e2eAdapted.misses,
    })
    summary.executions.push(e2eKey)

    // Jest JUnit shards from same CI run
    const jestKey = `ci:jest:${ciRun.id}:${attempt}`
    const jestErrors = []
    const xmlDocs = []
    let missingShard = false

    for (const shard of jestShardArts) {
      if (shard.expired) {
        missingShard = true
        jestErrors.push({
          source: "jest",
          reasonCode: "expired",
          message: `${shard.name} expired (7-day retention).`,
          at: new Date().toISOString(),
        })
        continue
      }
      const dest = path.join(cacheDir, "artifacts", `${ciRun.id}-${attempt}`, shard.name)
      try {
        await downloadArtifactViaGh({
          repoRoot,
          repository: repoSlug,
          runId: ciRun.id,
          artifactName: shard.name,
          destDir: dest,
          ghExec,
        })
        for (const xmlFile of findFilesRecursive(dest, (name) => name.endsWith(".xml"))) {
          xmlDocs.push(readFileSync(xmlFile, "utf8"))
        }
      } catch (err) {
        missingShard = true
        jestErrors.push({
          source: "jest",
          reasonCode: err.reasonCode ?? "api-error",
          message: sanitizeErrorSummary(err.message, 260),
          at: new Date().toISOString(),
        })
      }
    }

    const jestExecution = {
      executionKey: jestKey,
      origin: "ci",
      source: "jest",
      triggerStatus:
        ciRun.status !== "completed"
          ? "in-progress"
          : jestShardArts.length > 0
            ? "triggered"
            : "path-filtered",
      revisionVerified: true,
      revisionNote: "PR Jest runs incrementally via jest-plan (7-day shard retention).",
      repository: repoSlug,
      workflowName: ciRun.name ?? "CI/CD Pipeline",
      prNumber,
      prHeadSha: targetSha,
      testedSha: ciRun.head_sha ?? targetSha,
      buildSha: "",
      worktreeDirty: false,
      mode: "jest-ci",
      runId: ciRun.id,
      runAttempt: attempt,
      runUrl: ciRun.html_url ?? null,
      conclusion: jestShardArts.length > 0 ? mapConclusion(ciRun) : "not-triggered",
      completeness: xmlDocs.length === 0 ? "empty" : missingShard ? "partial" : "complete",
      completenessNote:
        xmlDocs.length > 0
          ? `Loaded ${xmlDocs.length} Jest JUnit XML shard document(s).`
          : "No Jest JUnit shard XMLs available for this run.",
      contentDigest: xmlDocs.length > 0 ? computeDigest(xmlDocs.join("\n")) : "",
      createdAt: ciRun.created_at ?? new Date().toISOString(),
      expiresAt: jestShardArts[0]?.expires_at ?? null,
    }

    const jestAdapted =
      xmlDocs.length > 0
        ? adaptJestJUnit({ catalog, xmlDocuments: xmlDocs, execution: jestExecution })
        : adaptUntriggeredSource({ catalog, execution: jestExecution })

    storeExecutionSnapshot(cacheDir, {
      execution: jestExecution,
      caseResults: jestAdapted.caseResults,
      sourceErrors: jestErrors,
      parsedArtifacts: xmlDocs.length,
      hits: jestAdapted.hits,
      misses: jestAdapted.misses,
    })
    summary.executions.push(jestKey)
  }

  // ── 2. Storybook Workflow ─────────────────────────────────────────────────
  if (!sbRun) {
    const sbTriggered = storybookPathsTriggered(changedFiles)
    const triggerStatus = sbTriggered === false ? "path-filtered" : "missing"
    const sbExec = {
      executionKey: `ci:storybook:pr-${prNumber}:${targetSha.slice(0, 12)}`,
      origin: "ci",
      source: "storybook",
      triggerStatus,
      revisionVerified: true,
      revisionNote:
        triggerStatus === "path-filtered"
          ? "Storybook workflow did not trigger because PR paths did not match .github/workflows/storybook.yml."
          : "No Storybook workflow run found for this PR head SHA.",
      repository: repoSlug,
      workflowName: "Storybook",
      prNumber,
      prHeadSha: targetSha,
      testedSha: targetSha,
      buildSha: "",
      worktreeDirty: false,
      mode: "storybook-quality",
      runId: null,
      runAttempt: null,
      runUrl: prInfo.url ?? null,
      conclusion: triggerStatus === "path-filtered" ? "not-triggered" : "unknown",
      completeness: "empty",
      completenessNote:
        triggerStatus === "path-filtered"
          ? "Path filter skipped Storybook (e.g. changes only under app/**/*.tsx or tests/e2e/web/**)."
          : "Storybook run missing for this revision.",
      contentDigest: "",
      createdAt: new Date().toISOString(),
      expiresAt: null,
    }
    const adapted = adaptUntriggeredSource({ catalog, execution: sbExec })
    storeExecutionSnapshot(cacheDir, {
      execution: sbExec,
      caseResults: adapted.caseResults,
      parsedArtifacts: 0,
      hits: 0,
      misses: adapted.misses,
    })
    summary.executions.push(sbExec.executionKey)
  } else {
    const attempt = Number(sbRun.run_attempt ?? 1)
    const sbKey = `ci:storybook:${sbRun.id}:${attempt}`
    const artifactsPayload = await ghJson(
      ["api", `repos/${repoSlug}/actions/runs/${sbRun.id}/artifacts?per_page=100`],
      repoRoot,
      ghExec
    )
    const artifacts = Array.isArray(artifactsPayload.artifacts) ? artifactsPayload.artifacts : []
    const sbArt = artifacts.find((a) => a.name === "storybook-quality")
    const sbErrors = []
    let sbRaw = null
    let sbDigest = ""
    let sbHtmlDir = null

    if (sbArt && !sbArt.expired) {
      const dest = path.join(cacheDir, "artifacts", `${sbRun.id}-${attempt}`, "storybook-quality")
      try {
        await downloadArtifactViaGh({
          repoRoot,
          repository: repoSlug,
          runId: sbRun.id,
          artifactName: "storybook-quality",
          destDir: dest,
          ghExec,
        })
        const jsonFiles = findFilesRecursive(
          dest,
          (name) => name === "results.json" || name.endsWith(".json")
        )
        const resultsJson =
          jsonFiles.find((f) => path.basename(f) === "results.json") ?? jsonFiles[0]
        if (resultsJson) {
          const text = readFileSync(resultsJson, "utf8")
          sbDigest = computeDigest(text)
          sbRaw = parseBoundedJson(text)
        }
        const htmlIndex = findFilesRecursive(dest, (name) => name === "index.html")[0]
        if (htmlIndex) sbHtmlDir = path.dirname(htmlIndex)
      } catch (err) {
        sbErrors.push({
          source: "storybook",
          reasonCode: err.reasonCode ?? "api-error",
          message: sanitizeErrorSummary(err.message, 260),
          at: new Date().toISOString(),
        })
      }
    } else if (sbArt?.expired) {
      sbErrors.push({
        source: "storybook",
        reasonCode: "expired",
        message: "storybook-quality artifact expired (7-day retention).",
        at: new Date().toISOString(),
      })
    }

    const sbExecution = {
      executionKey: sbKey,
      origin: "ci",
      source: "storybook",
      triggerStatus: sbRun.status !== "completed" ? "in-progress" : "triggered",
      revisionVerified: true,
      revisionNote: "Storybook quality suite (macos-26, retries: 0, 7-day retention).",
      repository: repoSlug,
      workflowName: sbRun.name ?? "Storybook",
      prNumber,
      prHeadSha: targetSha,
      testedSha: sbRun.head_sha ?? targetSha,
      buildSha: "",
      worktreeDirty: false,
      mode: "storybook-quality",
      runId: sbRun.id,
      runAttempt: attempt,
      runUrl: sbRun.html_url ?? null,
      conclusion: mapConclusion(sbRun),
      completeness: sbRaw ? "complete" : "empty",
      completenessNote: sbRaw
        ? "Loaded storybook-quality results.json."
        : sbArt?.expired
          ? "storybook-quality expired."
          : "storybook-quality artifact unavailable.",
      contentDigest: sbDigest,
      createdAt: sbRun.created_at ?? new Date().toISOString(),
      expiresAt: sbArt?.expires_at ?? null,
    }

    const sbAvailability = sbHtmlDir
      ? "cached-local"
      : sbArt
        ? sbArt.expired
          ? "expired"
          : "downloadable"
        : "missing"

    const sbAdapted = sbRaw
      ? adaptPlaywrightReport({
          catalog,
          rawReport: sbRaw,
          execution: sbExecution,
          reportArtifactMeta: {
            artifactId: sbArt?.id ?? null,
            artifactName: sbArt?.name ?? "storybook-quality",
            availability: sbAvailability,
            remoteUrl: sbRun.html_url ?? null,
            expiresAt: sbArt?.expires_at ?? null,
            htmlReport: sbArt
              ? {
                  name: "storybook-playwright-report",
                  artifactId: sbArt.id,
                  artifactName: sbArt.name,
                  localCachePath: sbHtmlDir,
                  remoteUrl: sbRun.html_url ?? null,
                  availability: sbAvailability,
                  expiresAt: sbArt.expires_at ?? null,
                }
              : null,
          },
          failOnFlaky: true,
        })
      : adaptUntriggeredSource({ catalog, execution: sbExecution })

    storeExecutionSnapshot(cacheDir, {
      execution: sbExecution,
      caseResults: sbAdapted.caseResults,
      sourceErrors: sbErrors,
      parsedArtifacts: sbRaw ? 1 : 0,
      hits: sbAdapted.hits,
      misses: sbAdapted.misses,
    })
    summary.executions.push(sbKey)
  }

  const { index, indexPath } = rebuildIndex({ repoRoot, cacheDir, catalogPath })
  return { ...summary, indexPath, stats: index.stats }
}

/**
 * Offline / fallback manual import for user-downloaded reports.
 * Missing metadata marks `revisionVerified: false` so it never merges across sources.
 */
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
    const stat = statSync(absReport)
    const files = stat.isDirectory()
      ? findFilesRecursive(absReport, (name) => name.endsWith(".xml"))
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

/**
 * Pick the default attempt for diagnosis: first failing attempt when present,
 * otherwise retry 0.
 */
export function selectDefaultAttempt(caseResult, requestedRetry = null) {
  const attempts = caseResult.attempts ?? []
  if (attempts.length === 0) return null
  if (requestedRetry !== null && requestedRetry !== undefined) {
    return attempts.find((a) => a.retryIndex === Number(requestedRetry)) ?? null
  }
  return attempts.find((a) => a.status === "failed" || a.status === "timedOut") ?? attempts[0]
}

/**
 * Resolve a trace ZIP or HTML report (downloading lazily via `gh` when needed)
 * and launch Playwright's native `show-trace` or `show-report`.
 */
export async function openTrace({
  repoRoot,
  cacheDir = path.resolve(repoRoot, DEFAULT_CACHE_DIR),
  catalogPath = DEFAULT_CATALOG_PATH,
  executionKey,
  caseId,
  retry = null,
  project = null,
  dryRun = false,
  ghExec = defaultExec,
  exec = defaultExec,
}) {
  const indexPath = path.join(cacheDir, "index.json")
  const index = existsSync(indexPath)
    ? parseBoundedJson(readFileSync(indexPath, "utf8"))
    : rebuildIndex({ repoRoot, cacheDir, catalogPath }).index

  const execution = index.executions.find((e) => e.executionKey === executionKey)
  if (!execution) {
    throw new Error(`Execution not found in local index: ${executionKey}`)
  }

  const matchingCases = index.caseResults.filter(
    (c) =>
      c.executionKey === executionKey &&
      (c.targetId === caseId || c.journeyId === caseId) &&
      (!project || c.project === project)
  )
  if (matchingCases.length === 0) {
    throw new Error(`Case "${caseId}" not found under execution "${executionKey}".`)
  }
  const caseResult = matchingCases[0]
  const attempt = selectDefaultAttempt(caseResult, retry)
  if (!attempt) {
    throw new Error(`No recorded attempts for "${caseId}" in "${executionKey}".`)
  }

  // 1. Prefer directly cached local trace zip
  const traceArtifact = attempt.artifacts.find((a) => a.kind === "trace")
  if (traceArtifact?.localCachePath && existsSync(traceArtifact.localCachePath)) {
    const command = ["exec", "playwright", "show-trace", traceArtifact.localCachePath]
    if (!dryRun) await exec("pnpm", command, { cwd: repoRoot, stdio: "inherit" })
    return {
      viewer: "show-trace",
      targetPath: traceArtifact.localCachePath,
      retryIndex: attempt.retryIndex,
      command: `pnpm ${command.join(" ")}`,
      lookupHint: `${caseResult.project} › ${caseResult.title} (retry #${attempt.retryIndex})`,
    }
  }

  // 2. Prefer cached local HTML report directory
  const htmlArtifact = attempt.artifacts.find((a) => a.kind === "html-report")
  let htmlDir =
    htmlArtifact?.localCachePath && existsSync(path.join(htmlArtifact.localCachePath, "index.html"))
      ? htmlArtifact.localCachePath
      : null

  // 3. Lazily download artifact via gh if downloadable
  const downloadable = traceArtifact ?? htmlArtifact
  if (!htmlDir && downloadable && downloadable.availability === "downloadable" && execution.runId) {
    const artifactName = downloadable.artifactName || "playwright-report"
    const destDir = path.join(
      cacheDir,
      "artifacts",
      `${execution.runId}-${execution.runAttempt ?? 1}`,
      artifactName
    )
    if (!existsSync(path.join(destDir, "index.html"))) {
      await downloadArtifactViaGh({
        repoRoot,
        repository: execution.repository || null,
        runId: execution.runId,
        artifactName,
        destDir,
        ghExec,
      })
    }
    const foundIndex = findFilesRecursive(destDir, (name) => name === "index.html")[0]
    if (foundIndex) htmlDir = path.dirname(foundIndex)

    // If a single trace zip is directly available under test-results, open it directly
    const zips = findFilesRecursive(
      destDir,
      (name) => name.endsWith(".zip") && name.includes("trace")
    )
    if (zips.length === 1) {
      const command = ["exec", "playwright", "show-trace", zips[0]]
      if (!dryRun) await exec("pnpm", command, { cwd: repoRoot, stdio: "inherit" })
      return {
        viewer: "show-trace",
        targetPath: zips[0],
        retryIndex: attempt.retryIndex,
        command: `pnpm ${command.join(" ")}`,
        lookupHint: `${caseResult.project} › ${caseResult.title} (retry #${attempt.retryIndex})`,
      }
    }
  }

  if (htmlDir) {
    const command = ["exec", "playwright", "show-report", htmlDir]
    if (!dryRun) await exec("pnpm", command, { cwd: repoRoot, stdio: "inherit" })
    return {
      viewer: "show-report",
      targetPath: htmlDir,
      retryIndex: attempt.retryIndex,
      testId: caseResult.testId || null,
      command: `pnpm ${command.join(" ")}`,
      lookupHint: `${caseResult.project} › ${caseResult.title} (retry #${attempt.retryIndex})${caseResult.testId ? ` — anchor #?testId=${caseResult.testId}` : ""}`,
    }
  }

  const reason =
    downloadable?.availability === "expired"
      ? "Artifact has expired."
      : attempt.hasTrace
        ? "Trace artifact is unavailable locally and has no downloadable CI run ID."
        : "This attempt did not retain a trace attachment."
  throw new Error(`${reason}${execution.runUrl ? ` Original run: ${execution.runUrl}` : ""}`)
}
