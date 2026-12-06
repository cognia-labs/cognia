#!/usr/bin/env node
/**
 * Stage-2 CI Journey Playground aggregator (called from `.github/workflows/report.yml`).
 *
 * Runs strictly from the trusted base branch with read-only artifact/metadata
 * access. Treats all PR-originated manifests, JSON reports, JUnit XMLs, titles,
 * and error strings as untrusted data. Never blocks or overrides existing CI
 * gate conclusions.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Command } from "commander"
import { execa } from "execa"
import {
  DEFAULT_CATALOG_PATH,
  adaptJestJUnit,
  adaptPlaywrightReport,
  adaptUntriggeredSource,
  atomicWriteFile,
  computeDigest,
  loadCatalog,
  rebuildIndex,
  storeExecutionSnapshot,
} from "../../dev/playground/adapters.mjs"
import {
  frontendImpactTriggered,
  selectDefaultAttempt,
  storybookPathsTriggered,
} from "../../dev/playground/github.mjs"
import {
  assertContainedPath,
  parseBoundedJson,
  sanitizeErrorSummary,
} from "../../dev/playground/schema.mjs"

async function defaultExec(cmd, args, options = {}) {
  return await execa(cmd, args, {
    cwd: options.cwd,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    stdio: options.stdio ?? "pipe",
    reject: false,
  })
}

async function ghJsonWithRetry(args, repoRoot, ghExec) {
  let lastError = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await ghExec("gh", args, { cwd: repoRoot })
    if (res.exitCode === 0) {
      return parseBoundedJson(String(res.stdout ?? "{}"))
    }
    const msg = sanitizeErrorSummary(res.stderr || res.stdout || `gh exited ${res.exitCode}`, 240)
    const isAuth = /401|403|not logged in|authentication/i.test(msg)
    const err = new Error(msg)
    err.reasonCode = isAuth ? "unauthorized" : "api-error"
    lastError = err
    if (isAuth) break
  }
  throw lastError
}

async function downloadArtifact(repoRoot, repository, runId, artifactName, destDir, ghExec) {
  mkdirSync(destDir, { recursive: true })
  const args = ["run", "download", String(runId), "--name", artifactName, "--dir", destDir]
  if (repository) args.push("--repo", repository)
  let lastError = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await ghExec("gh", args, { cwd: repoRoot })
    if (res.exitCode === 0) return destDir
    const msg = sanitizeErrorSummary(res.stderr || res.stdout || "download failed", 240)
    const err = new Error(`Failed to download ${artifactName}: ${msg}`)
    err.reasonCode = /401|403/i.test(msg) ? "unauthorized" : "api-error"
    lastError = err
    if (err.reasonCode === "unauthorized") break
  }
  throw lastError
}

function findFiles(rootDir, predicate) {
  if (!existsSync(rootDir)) return []
  const out = []
  const stack = [rootDir]
  while (stack.length > 0) {
    const dir = stack.pop()
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      assertContainedPath(rootDir, path.relative(rootDir, full))
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && predicate(entry.name, full)) out.push(full)
    }
  }
  return out.sort()
}

function pickLatestRun(runs, predicate) {
  const matched = runs.filter(predicate)
  if (matched.length === 0) return null
  return matched.sort((a, b) => {
    const cmp = String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""))
    if (cmp !== 0) return cmp
    return Number(b.run_attempt ?? 1) - Number(a.run_attempt ?? 1)
  })[0]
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

function escapeMdCell(value) {
  return sanitizeErrorSummary(String(value ?? ""), 140).replaceAll("|", "\\|")
}

/**
 * Render a concise read-only Markdown summary for GITHUB_STEP_SUMMARY / PR feedback.
 * All dynamic text is escaped so untrusted PR strings render strictly as text.
 */
export function renderPlaygroundSummary(index, meta = {}) {
  const lines = ["## Journey Playground (CI Evidence Index)", ""]
  const headerBits = []
  if (meta.prNumber) headerBits.push(`PR #${meta.prNumber}`)
  if (meta.headSha) headerBits.push(`\`${String(meta.headSha).slice(0, 12)}\``)
  if (meta.triggeringWorkflow)
    headerBits.push(`triggered by ${escapeMdCell(meta.triggeringWorkflow)}`)
  if (headerBits.length > 0) lines.push(headerBits.join(" · "), "")

  lines.push(
    "| Source | Trigger | Conclusion | Completeness | Tested SHA | Original Run |",
    "| --- | --- | --- | --- | --- | --- |"
  )
  for (const ex of index.executions) {
    const shaCell = ex.testedSha ? `\`${ex.testedSha.slice(0, 12)}\`` : "—"
    const linkCell = ex.runUrl ? `[View run](${ex.runUrl})` : "—"
    lines.push(
      `| \`${escapeMdCell(ex.source)}\` | ${escapeMdCell(ex.triggerStatus)} | ${escapeMdCell(ex.conclusion)} | ${escapeMdCell(ex.completeness)} | ${shaCell} | ${linkCell} |`
    )
  }
  lines.push("")

  for (const journey of index.catalog.journeys) {
    lines.push(`### Journey: ${escapeMdCell(journey.title)} (\`${escapeMdCell(journey.id)}\`)`, "")
    const journeyCases = index.caseResults.filter((c) => c.journeyId === journey.id)
    if (journeyCases.length === 0) {
      lines.push("_No mapped case results recorded._", "")
      continue
    }
    lines.push("| Source | Target | Project | Outcome | Gate / First failure |")
    lines.push("| --- | --- | --- | --- | --- |")
    for (const cr of journeyCases) {
      const defAttempt = selectDefaultAttempt(cr)
      let detail = cr.gateConclusion || cr.selectionStatus
      if (defAttempt && (defAttempt.status === "failed" || defAttempt.status === "timedOut")) {
        const failedStep = (defAttempt.steps ?? []).find((s) => s.error)
        detail = `retry #${defAttempt.retryIndex}: ${failedStep ? failedStep.title : defAttempt.errorSummary || defAttempt.status}`
        if (defAttempt.hasTrace) detail += " (trace retained)"
      }
      lines.push(
        `| \`${escapeMdCell(cr.source)}\` | \`${escapeMdCell(cr.targetId)}\` | ${escapeMdCell(cr.project || "—")} | ${escapeMdCell(cr.outcome)} | ${escapeMdCell(detail)} |`
      )
    }
    lines.push("")
  }

  if (index.sourceErrors.length > 0) {
    lines.push("### Source diagnostics", "")
    for (const err of index.sourceErrors) {
      lines.push(
        `- \`${escapeMdCell(err.source)}\` (${escapeMdCell(err.reasonCode)}): ${escapeMdCell(err.message)}`
      )
    }
    lines.push("")
  }

  if (meta.prNumber) {
    lines.push(
      "### Local diagnosis",
      "",
      "```bash",
      `pnpm playground pull --pr ${meta.prNumber}`,
      "pnpm playground open",
      "```",
      ""
    )
  }

  const s = index.stats
  lines.push(
    `<sub>Playground stats: ${s.durationMs}ms · ${s.indexBytes} bytes · artifacts=${s.parsedArtifacts} · hits=${s.mappedHits} · misses=${s.mappedMisses} · untriggered=${s.untriggeredSources} · partial=${s.partialExecutions}${index.truncated ? " · TRUNCATED" : ""}</sub>`,
    ""
  )

  return lines.join("\n")
}

/**
 * Aggregate CI/CD Pipeline + Storybook + Jest evidence for one PR/headSha into
 * a portable `< 1 MiB` Playground index and Markdown summary.
 */
export async function aggregateCiPlayground({
  repoRoot,
  cacheDir,
  catalogPath = DEFAULT_CATALOG_PATH,
  repository,
  headSha,
  prNumber = null,
  triggeringWorkflow = "",
  outIndex = null,
  outSummary = null,
  ghExec = defaultExec,
}) {
  if (!repository || !headSha) {
    throw new Error("Both --repo and --head-sha are required for CI playground aggregation.")
  }

  const catalog = loadCatalog(catalogPath)
  let changedFiles = []
  let prUrl = null

  if (prNumber) {
    try {
      const prPayload = await ghJsonWithRetry(
        ["api", `repos/${repository}/pulls/${prNumber}/files?per_page=100`],
        repoRoot,
        ghExec
      )
      if (Array.isArray(prPayload)) {
        changedFiles = prPayload.map((f) => String(f.filename ?? ""))
      }
      prUrl = `https://github.com/${repository}/pull/${prNumber}`
    } catch {
      // Non-fatal: fall back to unknown path-filter status
    }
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

  // ── Product E2E & Jest from CI/CD Pipeline ────────────────────────────────
  if (!ciRun) {
    const triggered = frontendImpactTriggered(changedFiles)
    const triggerStatus = triggered === false ? "path-filtered" : "missing"
    const execObj = {
      executionKey: `ci:product-e2e:${headSha.slice(0, 12)}`,
      origin: "ci",
      source: "product-e2e",
      triggerStatus,
      revisionVerified: true,
      revisionNote: "No CI/CD Pipeline run found for this head SHA.",
      repository,
      workflowName: "CI/CD Pipeline",
      prNumber: prNumber ? Number(prNumber) : null,
      prHeadSha: headSha,
      testedSha: headSha,
      buildSha: "",
      worktreeDirty: false,
      mode: "ci-static",
      runId: null,
      runAttempt: null,
      runUrl: prUrl,
      conclusion: triggerStatus === "path-filtered" ? "not-triggered" : "unknown",
      completeness: "empty",
      completenessNote:
        triggerStatus === "path-filtered"
          ? "Frontend E2E was skipped by change impact filter."
          : "Waiting for CI/CD Pipeline run.",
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
  } else {
    const attempt = Number(ciRun.run_attempt ?? 1)
    const artifactsPayload = await ghJsonWithRetry(
      ["api", `repos/${repository}/actions/runs/${ciRun.id}/artifacts?per_page=100`],
      repoRoot,
      ghExec
    )
    const artifacts = Array.isArray(artifactsPayload.artifacts) ? artifactsPayload.artifacts : []
    const pwJsonArt = artifacts.find((a) => a.name === "playwright-json")
    const pwHtmlArt = artifacts.find((a) => a.name === "playwright-report")
    const manifestArt = artifacts.find((a) => a.name === "playground-manifest-product-e2e")
    const jestShardArts = artifacts.filter((a) => /^jest-shard-\d+$/.test(a.name))

    // Optional P2 product-e2e manifest
    let manifest = null
    const e2eErrors = []
    if (manifestArt && !manifestArt.expired) {
      const dest = path.join(cacheDir, "artifacts", `${ciRun.id}-${attempt}`, "manifest-e2e")
      try {
        await downloadArtifact(repoRoot, repository, ciRun.id, manifestArt.name, dest, ghExec)
        const files = findFiles(dest, (n) => n.endsWith(".json"))
        if (files[0]) manifest = parseBoundedJson(readFileSync(files[0], "utf8"))
      } catch (err) {
        e2eErrors.push({
          source: "product-e2e",
          reasonCode: err.reasonCode ?? "api-error",
          message: sanitizeErrorSummary(err.message, 260),
          at: new Date().toISOString(),
        })
      }
    }

    let e2eRaw = null
    let e2eDigest = ""
    if (pwJsonArt && !pwJsonArt.expired) {
      const dest = path.join(cacheDir, "artifacts", `${ciRun.id}-${attempt}`, "playwright-json")
      try {
        await downloadArtifact(repoRoot, repository, ciRun.id, pwJsonArt.name, dest, ghExec)
        const files = findFiles(dest, (n) => n.endsWith(".json"))
        if (files[0]) {
          const text = readFileSync(files[0], "utf8")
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
        message: "playwright-json expired (14-day retention).",
        at: new Date().toISOString(),
      })
    }

    const e2ePathFiltered =
      !pwJsonArt && ciRun.status === "completed" && frontendImpactTriggered(changedFiles) === false
    const completeness = manifest?.completeness
      ? manifest.completeness
      : e2eRaw
        ? "complete"
        : "empty"
    const e2eExec = {
      executionKey: `ci:product-e2e:${ciRun.id}:${attempt}`,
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
      revisionNote: manifest
        ? `Manifest verified buildSha=${String(manifest.buildSha || "").slice(0, 12)} (${manifest.presentShardCount}/${manifest.expectedShardCount} shards).`
        : "Associated by workflow_run head_sha (no P2 manifest found in this run).",
      repository,
      workflowName: ciRun.name ?? "CI/CD Pipeline",
      prNumber: prNumber ? Number(prNumber) : (manifest?.prNumber ?? null),
      prHeadSha: headSha,
      testedSha: manifest?.testedSha || ciRun.head_sha || headSha,
      buildSha: manifest?.buildSha || "",
      worktreeDirty: false,
      mode: "ci-static",
      runId: ciRun.id,
      runAttempt: attempt,
      runUrl: ciRun.html_url ?? null,
      conclusion: e2ePathFiltered ? "not-triggered" : mapConclusion(ciRun),
      completeness,
      completenessNote:
        manifest?.completenessNote ||
        (e2eRaw ? "Loaded merged playwright-json." : "playwright-json not available."),
      contentDigest: e2eDigest,
      createdAt: ciRun.created_at ?? new Date().toISOString(),
      expiresAt: pwJsonArt?.expires_at ?? null,
    }

    const reportAvailability = pwHtmlArt
      ? pwHtmlArt.expired
        ? "expired"
        : "downloadable"
      : "missing"
    const e2eAdapted = e2eRaw
      ? adaptPlaywrightReport({
          catalog,
          rawReport: e2eRaw,
          execution: e2eExec,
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
                  localCachePath: null,
                  remoteUrl: ciRun.html_url ?? null,
                  availability: reportAvailability,
                  expiresAt: pwHtmlArt.expires_at ?? null,
                }
              : null,
          },
          failOnFlaky: true,
        })
      : adaptUntriggeredSource({ catalog, execution: e2eExec })

    storeExecutionSnapshot(cacheDir, {
      execution: e2eExec,
      caseResults: e2eAdapted.caseResults,
      sourceErrors: e2eErrors,
      parsedArtifacts: (e2eRaw ? 1 : 0) + (manifest ? 1 : 0),
      hits: e2eAdapted.hits,
      misses: e2eAdapted.misses,
    })

    // Jest shards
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
        await downloadArtifact(repoRoot, repository, ciRun.id, shard.name, dest, ghExec)
        for (const xmlFile of findFiles(dest, (n) => n.endsWith(".xml"))) {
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

    const jestExec = {
      executionKey: `ci:jest:${ciRun.id}:${attempt}`,
      origin: "ci",
      source: "jest",
      triggerStatus:
        ciRun.status !== "completed"
          ? "in-progress"
          : jestShardArts.length > 0
            ? "triggered"
            : "path-filtered",
      revisionVerified: true,
      revisionNote: "Incremental PR Jest shards (7-day retention).",
      repository,
      workflowName: ciRun.name ?? "CI/CD Pipeline",
      prNumber: prNumber ? Number(prNumber) : null,
      prHeadSha: headSha,
      testedSha: ciRun.head_sha || headSha,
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
          ? `Loaded ${xmlDocs.length} Jest JUnit XML shard(s).`
          : "No Jest JUnit XML shards present.",
      contentDigest: xmlDocs.length > 0 ? computeDigest(xmlDocs.join("\n")) : "",
      createdAt: ciRun.created_at ?? new Date().toISOString(),
      expiresAt: jestShardArts[0]?.expires_at ?? null,
    }
    const jestAdapted =
      xmlDocs.length > 0
        ? adaptJestJUnit({ catalog, xmlDocuments: xmlDocs, execution: jestExec })
        : adaptUntriggeredSource({ catalog, execution: jestExec })
    storeExecutionSnapshot(cacheDir, {
      execution: jestExec,
      caseResults: jestAdapted.caseResults,
      sourceErrors: jestErrors,
      parsedArtifacts: xmlDocs.length,
      hits: jestAdapted.hits,
      misses: jestAdapted.misses,
    })
  }

  // ── Storybook Workflow ────────────────────────────────────────────────────
  if (!sbRun) {
    const sbTriggered = storybookPathsTriggered(changedFiles)
    const triggerStatus = sbTriggered === false ? "path-filtered" : "missing"
    const sbExec = {
      executionKey: `ci:storybook:${headSha.slice(0, 12)}`,
      origin: "ci",
      source: "storybook",
      triggerStatus,
      revisionVerified: true,
      revisionNote:
        triggerStatus === "path-filtered"
          ? "Storybook path filter did not match PR files."
          : "Storybook workflow run not yet available for this head SHA.",
      repository,
      workflowName: "Storybook",
      prNumber: prNumber ? Number(prNumber) : null,
      prHeadSha: headSha,
      testedSha: headSha,
      buildSha: "",
      worktreeDirty: false,
      mode: "storybook-quality",
      runId: null,
      runAttempt: null,
      runUrl: prUrl,
      conclusion: triggerStatus === "path-filtered" ? "not-triggered" : "unknown",
      completeness: "empty",
      completenessNote:
        triggerStatus === "path-filtered"
          ? "Storybook skipped by path filter."
          : "Storybook run pending or missing.",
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
  } else {
    const attempt = Number(sbRun.run_attempt ?? 1)
    const artifactsPayload = await ghJsonWithRetry(
      ["api", `repos/${repository}/actions/runs/${sbRun.id}/artifacts?per_page=100`],
      repoRoot,
      ghExec
    )
    const artifacts = Array.isArray(artifactsPayload.artifacts) ? artifactsPayload.artifacts : []
    const sbArt = artifacts.find((a) => a.name === "storybook-quality")
    const sbErrors = []
    let sbRaw = null
    let sbManifest = null
    let sbDigest = ""

    if (sbArt && !sbArt.expired) {
      const dest = path.join(cacheDir, "artifacts", `${sbRun.id}-${attempt}`, "storybook-quality")
      try {
        await downloadArtifact(repoRoot, repository, sbRun.id, sbArt.name, dest, ghExec)
        const resultsFile = findFiles(dest, (n) => n === "results.json")[0]
        if (resultsFile) {
          const text = readFileSync(resultsFile, "utf8")
          sbDigest = computeDigest(text)
          sbRaw = parseBoundedJson(text)
        }
        const manifestFile = findFiles(dest, (n) => n === "playground-manifest.json")[0]
        if (manifestFile) {
          sbManifest = parseBoundedJson(readFileSync(manifestFile, "utf8"))
        }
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
        message: "storybook-quality expired (7-day retention).",
        at: new Date().toISOString(),
      })
    }

    const sbExec = {
      executionKey: `ci:storybook:${sbRun.id}:${attempt}`,
      origin: "ci",
      source: "storybook",
      triggerStatus: sbRun.status !== "completed" ? "in-progress" : "triggered",
      revisionVerified: true,
      revisionNote: sbManifest
        ? `Storybook manifest verified (${sbManifest.storySelectionCount} selected story files).`
        : "Storybook quality run (macos-26, retries: 0, 7-day retention).",
      repository,
      workflowName: sbRun.name ?? "Storybook",
      prNumber: prNumber ? Number(prNumber) : (sbManifest?.prNumber ?? null),
      prHeadSha: headSha,
      testedSha: sbManifest?.testedSha || sbRun.head_sha || headSha,
      buildSha: sbManifest?.buildSha || "",
      worktreeDirty: false,
      mode: "storybook-quality",
      runId: sbRun.id,
      runAttempt: attempt,
      runUrl: sbRun.html_url ?? null,
      conclusion: mapConclusion(sbRun),
      completeness: sbRaw ? "complete" : "empty",
      completenessNote:
        sbManifest?.completenessNote ||
        (sbRaw ? "Loaded storybook-quality." : "storybook-quality unavailable."),
      contentDigest: sbDigest,
      createdAt: sbRun.created_at ?? new Date().toISOString(),
      expiresAt: sbArt?.expires_at ?? null,
    }

    const sbAvailability = sbArt ? (sbArt.expired ? "expired" : "downloadable") : "missing"
    const sbAdapted = sbRaw
      ? adaptPlaywrightReport({
          catalog,
          rawReport: sbRaw,
          execution: sbExec,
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
                  localCachePath: null,
                  remoteUrl: sbRun.html_url ?? null,
                  availability: sbAvailability,
                  expiresAt: sbArt.expires_at ?? null,
                }
              : null,
          },
          failOnFlaky: true,
        })
      : adaptUntriggeredSource({ catalog, execution: sbExec })

    storeExecutionSnapshot(cacheDir, {
      execution: sbExec,
      caseResults: sbAdapted.caseResults,
      sourceErrors: sbErrors,
      parsedArtifacts: (sbRaw ? 1 : 0) + (sbManifest ? 1 : 0),
      hits: sbAdapted.hits,
      misses: sbAdapted.misses,
    })
  }

  const { index, indexPath } = rebuildIndex({ repoRoot, cacheDir, catalogPath })
  if (outIndex && path.resolve(outIndex) !== path.resolve(indexPath)) {
    atomicWriteFile(outIndex, readFileSync(indexPath, "utf8"))
  }

  const markdown = renderPlaygroundSummary(index, {
    prNumber,
    headSha,
    triggeringWorkflow,
  })
  if (outSummary) {
    mkdirSync(path.dirname(outSummary), { recursive: true })
    writeFileSync(outSummary, markdown, "utf8")
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${markdown}\n`)
    } catch {
      // Never fail CI report when summary file is unavailable
    }
  }

  return { index, indexPath: outIndex || indexPath, markdown }
}

export function createAggregateCli() {
  return new Command()
    .name("playground-aggregate")
    .description(
      "Aggregate CI/CD Pipeline and Storybook artifacts into a read-only Playground index."
    )
    .requiredOption("--repo <owner/repo>", "Repository slug.")
    .requiredOption("--head-sha <sha>", "PR / commit head SHA.")
    .option("--pr <number>", "Pull request number if resolved.")
    .option("--trigger-workflow <name>", "Triggering workflow name.", "")
    .option("--cache-dir <dir>", "Working cache directory.", ".cache/ci/playground")
    .option(
      "--out-index <file>",
      "Output compact index JSON path.",
      ".cache/ci/playground-index/index.json"
    )
    .option(
      "--out-summary <file>",
      "Output Markdown summary path.",
      ".cache/ci/playground-index/summary.md"
    )
    .action(async (opts) => {
      const repoRoot = process.cwd()
      const res = await aggregateCiPlayground({
        repoRoot,
        cacheDir: path.resolve(repoRoot, opts.cacheDir),
        repository: opts.repo,
        headSha: opts.headSha,
        prNumber: opts.pr ? Number(opts.pr) : null,
        triggeringWorkflow: opts.triggerWorkflow,
        outIndex: path.resolve(repoRoot, opts.outIndex),
        outSummary: path.resolve(repoRoot, opts.outSummary),
      })
      process.stdout.write(
        `[playground-aggregate] wrote ${res.indexPath} (${res.index.stats.indexBytes} bytes, executions=${res.index.executions.length})\n`
      )
    })
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createAggregateCli()
    .parseAsync(process.argv)
    .catch((err) => {
      process.stderr.write(
        `[playground-aggregate] ${err instanceof Error ? err.message : String(err)}\n`
      )
      process.exitCode = 1
    })
}
