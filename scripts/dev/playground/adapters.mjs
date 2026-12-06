import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseJUnitDetailed } from "../../ci/report/junit.mjs"
import { auditE2eSystem } from "./coverage.mjs"
import { buildStabilityHistory, loadPersistedHistory, savePersistedHistory } from "./history.mjs"
import { projectPlaywrightTests } from "../../ci/report/playwright.mjs"
import {
  MAX_INDEX_BYTES,
  MAX_STEP_COUNT,
  SCHEMA_VERSION,
  catalogSchema,
  executionSchema,
  finalizePlaygroundIndex,
  parseBoundedJson,
  sanitizeErrorSummary,
} from "./schema.mjs"

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_CATALOG_PATH = path.join(MODULE_DIR, "journeys.json")
export const DEFAULT_CACHE_DIR = ".cache/playground"

export function loadCatalog(catalogPath = DEFAULT_CATALOG_PATH) {
  const raw = readFileSync(catalogPath, "utf8")
  return catalogSchema.parse(parseBoundedJson(raw))
}

export function buildStorybookPermalink(baseUrl, storyId) {
  const trimmed = baseUrl.replace(/\/$/, "")
  return `${trimmed}/?path=/story/${encodeURIComponent(storyId)}`
}

export function computeDigest(text) {
  return `sha256:${createHash("sha256")
    .update(String(text ?? ""), "utf8")
    .digest("hex")
    .slice(0, 16)}`
}

export function inspectStorybookCatalog(catalog, repoRoot) {
  const absIndexPath = path.resolve(repoRoot, catalog.storybookIndexPath)
  const storyStatuses = {}
  const allStories = catalog.journeys.flatMap((j) => j.storybookTargets)

  if (!existsSync(absIndexPath)) {
    for (const target of allStories) {
      storyStatuses[target.storyId] = {
        indexed: false,
        qualityTagged: false,
        permalink: buildStorybookPermalink(catalog.storybookBaseUrl, target.storyId),
      }
    }
    return {
      available: false,
      baseUrl: catalog.storybookBaseUrl,
      indexPath: catalog.storybookIndexPath,
      storyStatuses,
      note: "Storybook static index not built yet. Run `pnpm storybook:quality:build` to generate index.json, or `pnpm storybook` to browse live stories.",
    }
  }

  try {
    const parsed = parseBoundedJson(readFileSync(absIndexPath, "utf8"))
    const entries = parsed?.entries ?? {}
    let missingCount = 0
    for (const target of allStories) {
      const entry = entries[target.storyId]
      const indexed = Boolean(entry && entry.type === "story")
      const qualityTagged = Boolean(
        indexed && Array.isArray(entry.tags) && entry.tags.includes("quality")
      )
      if (!indexed) missingCount += 1
      storyStatuses[target.storyId] = {
        indexed,
        qualityTagged,
        permalink: buildStorybookPermalink(catalog.storybookBaseUrl, target.storyId),
      }
    }
    return {
      available: true,
      baseUrl: catalog.storybookBaseUrl,
      indexPath: catalog.storybookIndexPath,
      storyStatuses,
      note:
        missingCount > 0
          ? `${missingCount} mapped story(s) missing from ${catalog.storybookIndexPath}. Rebuild with \`pnpm storybook:quality:build\`.`
          : "All mapped stories indexed in local Storybook quality build.",
    }
  } catch (error) {
    for (const target of allStories) {
      storyStatuses[target.storyId] = {
        indexed: false,
        qualityTagged: false,
        permalink: buildStorybookPermalink(catalog.storybookBaseUrl, target.storyId),
      }
    }
    return {
      available: false,
      baseUrl: catalog.storybookBaseUrl,
      indexPath: catalog.storybookIndexPath,
      storyStatuses,
      note: `Failed to parse ${catalog.storybookIndexPath}: ${sanitizeErrorSummary(error instanceof Error ? error.message : String(error), 180)}`,
    }
  }
}

function normalizeSteps(steps, budget = { count: 0 }) {
  if (!Array.isArray(steps) || budget.count >= MAX_STEP_COUNT) return []
  const out = []
  for (const step of steps) {
    if (budget.count >= MAX_STEP_COUNT) break
    budget.count += 1
    out.push({
      title: String(step?.title ?? "").slice(0, 300),
      subtitle: typeof step?.subtitle === "string" ? step.subtitle.slice(0, 300) : null,
      durationMs: Math.max(0, Number(step?.durationMs ?? step?.duration ?? 0)),
      error: sanitizeErrorSummary(step?.error ?? ""),
      steps: normalizeSteps(step?.steps, budget),
    })
  }
  return out
}

function normalizeAttemptStatus(status) {
  switch (status) {
    case "passed":
    case "failed":
    case "timedOut":
    case "skipped":
    case "interrupted":
      return status
    default:
      return "unknown"
  }
}

function resolvePlaywrightOutcome(projected) {
  const status = projected.status
  const attempts = projected.attempts ?? []
  const last = attempts[attempts.length - 1]
  if (status === "flaky") return "flaky"
  if (attempts.length > 1 && (status === "expected" || last?.status === "passed")) return "flaky"
  if (
    projected.expectedStatus === "failed" &&
    (status === "expected" || last?.status === "failed")
  ) {
    return "expected-failure"
  }
  if (status === "expected" || status === "passed") return "passed"
  if (status === "skipped") return "skipped"
  if (last?.status === "interrupted") return "interrupted"
  if (status === "unexpected" || status === "failed" || status === "timedOut") return "failed"
  if (last?.status === "passed") return "passed"
  if (last?.status === "failed" || last?.status === "timedOut") return "failed"
  return "unknown"
}

function classifyAttachmentKind(attachment) {
  const name = String(attachment.name ?? "").toLowerCase()
  const contentType = String(attachment.contentType ?? "").toLowerCase()
  if (name === "trace" || (name.includes("trace") && contentType.includes("zip"))) return "trace"
  if (name.includes("diff") || name.endsWith("-expected.png") || name.endsWith("-actual.png")) {
    return "visual-diff"
  }
  if (contentType.startsWith("image/") || name.includes("screenshot")) return "screenshot"
  if (contentType.startsWith("video/") || name.includes("video")) return "video"
  return null
}

function buildAttemptRecords(projected, reportArtifactMeta) {
  return (projected.attempts ?? []).map((attempt, index) => {
    const artifacts = []
    let hasTrace = false
    for (const att of attempt.attachments ?? []) {
      const kind = classifyAttachmentKind(att)
      if (!kind) continue
      if (kind === "trace") hasTrace = true
      const localPath = att.path && existsSync(att.path) ? att.path : null
      const availability = localPath
        ? "cached-local"
        : (reportArtifactMeta?.availability ?? "not-retained")
      artifacts.push({
        kind,
        name: att.name,
        artifactId: reportArtifactMeta?.artifactId ?? null,
        artifactName: reportArtifactMeta?.artifactName ?? null,
        localCachePath: localPath,
        remoteUrl: reportArtifactMeta?.remoteUrl ?? null,
        availability,
        expiresAt: reportArtifactMeta?.expiresAt ?? null,
      })
    }
    if (reportArtifactMeta?.htmlReport) {
      artifacts.push({
        kind: "html-report",
        name: reportArtifactMeta.htmlReport.name ?? "playwright-report",
        artifactId: reportArtifactMeta.htmlReport.artifactId ?? null,
        artifactName: reportArtifactMeta.htmlReport.artifactName ?? null,
        localCachePath: reportArtifactMeta.htmlReport.localCachePath ?? null,
        remoteUrl: reportArtifactMeta.htmlReport.remoteUrl ?? null,
        availability: reportArtifactMeta.htmlReport.availability ?? "downloadable",
        expiresAt: reportArtifactMeta.htmlReport.expiresAt ?? null,
      })
    }
    return {
      retryIndex: typeof attempt.retryIndex === "number" ? attempt.retryIndex : index,
      status: normalizeAttemptStatus(attempt.status),
      durationMs: Math.max(0, Number(attempt.durationMs ?? 0)),
      startTime: attempt.startTime ?? null,
      steps: normalizeSteps(attempt.steps),
      errorSummary: sanitizeErrorSummary(attempt.error ?? ""),
      hasTrace,
      artifacts,
    }
  })
}

function hasAnnotation(projected, type, value) {
  return (projected.annotations ?? []).some(
    (entry) => entry.type === type && entry.description === value
  )
}

function matchProductTarget(projected, target) {
  if (hasAnnotation(projected, target.annotationType, target.annotationValue)) {
    return !target.project || projected.project === target.project
  }
  const normalizedFile = String(projected.file ?? "").replaceAll("\\", "/")
  const fileMatches =
    normalizedFile === target.file ||
    normalizedFile === target.specFileRelative ||
    normalizedFile.endsWith(`/${target.specFileRelative}`)
  const projectMatches = !target.project || projected.project === target.project
  return fileMatches && projectMatches && projected.title.includes(target.grep)
}

function matchStorybookTarget(projected, target) {
  if (hasAnnotation(projected, "storybook-id", target.storyId)) return true
  return (
    projected.title.includes(target.storyId) &&
    projected.title.includes("renders, completes play and passes WCAG")
  )
}

function matchVisualTarget(projected, target) {
  if (target.storyId && hasAnnotation(projected, "storybook-id", target.storyId)) return true
  return projected.title.includes(target.title)
}

/**
 * Adapt one Playwright JSON report (either product E2E or Storybook workshop)
 * into normalized CaseResult records mapped to the catalog. Pure.
 */
export function adaptPlaywrightReport({
  catalog,
  rawReport,
  execution,
  reportArtifactMeta = null,
  failOnFlaky = true,
}) {
  const projectedList = projectPlaywrightTests(rawReport)
  const results = []
  let hits = 0
  let misses = 0

  for (const journey of catalog.journeys) {
    if (execution.source === "product-e2e") {
      for (const target of journey.playwrightTargets) {
        const matches = projectedList.filter((item) => matchProductTarget(item, target))
        if (matches.length === 0) {
          misses += 1
          results.push({
            executionKey: execution.executionKey,
            journeyId: journey.id,
            source: "product-e2e",
            targetId: target.id,
            project: target.project,
            testId: "",
            file: target.file,
            title: target.title,
            selectionStatus:
              execution.completeness === "partial" ? "shard-missing" : "tag-unselected",
            expectedStatus: "passed",
            outcome: "unselected",
            gateConclusion:
              execution.completeness === "partial" ? "partial-shards" : "not-selected",
            attempts: [],
          })
          continue
        }
        hits += matches.length
        for (const match of matches) {
          const outcome = resolvePlaywrightOutcome(match)
          results.push({
            executionKey: execution.executionKey,
            journeyId: journey.id,
            source: "product-e2e",
            targetId: target.id,
            project: match.project,
            testId: match.id,
            file: match.file,
            title: match.title,
            selectionStatus: "ran",
            expectedStatus: match.expectedStatus,
            outcome,
            gateConclusion:
              outcome === "flaky" && failOnFlaky ? "gate-failed (failOnFlakyTests)" : outcome,
            attempts: buildAttemptRecords(match, reportArtifactMeta),
          })
        }
      }
    } else if (execution.source === "storybook") {
      for (const target of journey.storybookTargets) {
        const matches = projectedList.filter((item) => matchStorybookTarget(item, target))
        if (matches.length === 0) {
          misses += 1
          results.push({
            executionKey: execution.executionKey,
            journeyId: journey.id,
            source: "storybook",
            targetId: target.id,
            project: "",
            testId: "",
            file: target.storyFile,
            title: target.title,
            selectionStatus:
              execution.completeness === "partial" ? "shard-missing" : "tag-unselected",
            expectedStatus: "passed",
            outcome: "unselected",
            gateConclusion: "not-in-selection",
            attempts: [],
          })
          continue
        }
        hits += matches.length
        for (const match of matches) {
          const outcome = resolvePlaywrightOutcome(match)
          results.push({
            executionKey: execution.executionKey,
            journeyId: journey.id,
            source: "storybook",
            targetId: target.id,
            project: match.project,
            testId: match.id,
            file: match.file,
            title: match.title,
            selectionStatus: "ran",
            expectedStatus: match.expectedStatus,
            outcome,
            gateConclusion: outcome === "flaky" ? "gate-failed (failOnFlakyTests)" : outcome,
            attempts: buildAttemptRecords(match, reportArtifactMeta),
          })
        }
      }

      for (const visual of journey.visualTargets.filter((v) => v.source === "storybook")) {
        const matches = projectedList.filter((item) => matchVisualTarget(item, visual))
        for (const match of matches) {
          hits += 1
          const outcome = resolvePlaywrightOutcome(match)
          results.push({
            executionKey: execution.executionKey,
            journeyId: journey.id,
            source: "storybook",
            targetId: visual.id,
            project: match.project,
            testId: match.id,
            file: match.file,
            title: match.title,
            selectionStatus: "ran",
            expectedStatus: match.expectedStatus,
            outcome,
            gateConclusion: outcome,
            attempts: buildAttemptRecords(match, reportArtifactMeta),
          })
        }
      }
    }
  }

  return { caseResults: results, hits, misses }
}

/**
 * Adapt one or more Jest JUnit XML documents into normalized CaseResult
 * records, using `<testsuite name="...">` file paths and `ancestorTitles`.
 * Pure.
 */
export function adaptJestJUnit({ catalog, xmlDocuments, execution }) {
  const parsedDocs = xmlDocuments.map((xml) => parseJUnitDetailed(xml))
  const allCases = parsedDocs.flatMap((doc) => doc.cases)
  const results = []
  let hits = 0
  let misses = 0

  for (const journey of catalog.journeys) {
    for (const target of journey.jestTargets) {
      const normalizedTargetFile = target.file.replaceAll("\\", "/").replace(/^\.\//, "")
      const matched = allCases.filter((item) => {
        const itemFile = item.file.replaceAll("\\", "/").replace(/^\.\//, "")
        if (itemFile !== normalizedTargetFile && !itemFile.endsWith(`/${normalizedTargetFile}`)) {
          return false
        }
        if (target.ancestorTitles?.length) {
          const prefixMatch = target.ancestorTitles.every(
            (ancestor, idx) => item.ancestorTitles[idx] === ancestor
          )
          if (!prefixMatch) return false
        }
        if (target.name && item.name !== target.name) return false
        return true
      })

      if (matched.length === 0) {
        misses += 1
        const selectionStatus =
          execution.completeness === "partial" ? "shard-missing" : "incremental-unselected"
        results.push({
          executionKey: execution.executionKey,
          journeyId: journey.id,
          source: "jest",
          targetId: target.id,
          project: "jest",
          testId: "",
          file: target.file,
          title: target.name ? `${target.file} › ${target.name}` : target.file,
          selectionStatus,
          expectedStatus: "passed",
          outcome: "unselected",
          gateConclusion:
            selectionStatus === "shard-missing" ? "missing-shard" : "not-selected-by-jest-plan",
          attempts: [],
        })
        continue
      }

      hits += 1
      const failed = matched.filter((c) => c.status === "failed")
      const skipped = matched.filter((c) => c.status === "skipped")
      const outcome =
        failed.length > 0 ? "failed" : skipped.length === matched.length ? "skipped" : "passed"
      const totalMs = Math.round(matched.reduce((sum, c) => sum + (c.time || 0) * 1000, 0))
      const steps = matched.slice(0, MAX_STEP_COUNT).map((c) => ({
        title: [...c.ancestorTitles, c.name].filter(Boolean).join(" › "),
        subtitle: c.status,
        durationMs: Math.round((c.time || 0) * 1000),
        error: sanitizeErrorSummary(c.message),
        steps: [],
      }))

      results.push({
        executionKey: execution.executionKey,
        journeyId: journey.id,
        source: "jest",
        targetId: target.id,
        project: "jest",
        testId: "",
        file: target.file,
        title: `${target.file} (${matched.length} case${matched.length === 1 ? "" : "s"})`,
        selectionStatus: "ran",
        expectedStatus: "passed",
        outcome,
        gateConclusion: outcome,
        attempts: [
          {
            retryIndex: 0,
            status: outcome === "passed" ? "passed" : outcome === "skipped" ? "skipped" : "failed",
            durationMs: totalMs,
            startTime: execution.createdAt,
            steps,
            errorSummary: failed.length
              ? sanitizeErrorSummary(`${failed[0].name}: ${failed[0].message}`)
              : "",
            hasTrace: false,
            artifacts: [],
          },
        ],
      })
    }
  }

  return { caseResults: results, hits, misses }
}

/**
 * Produce explicit placeholder CaseResults for a source that was path-filtered,
 * still in-progress, or missing so UI renders the reason rather than silence.
 */
export function adaptUntriggeredSource({ catalog, execution }) {
  const results = []
  const selectionStatus = execution.triggerStatus === "path-filtered" ? "path-filtered" : "unknown"
  const outcome = execution.triggerStatus === "path-filtered" ? "unselected" : "unknown"

  for (const journey of catalog.journeys) {
    const targets =
      execution.source === "storybook"
        ? journey.storybookTargets.map((t) => ({
            id: t.id,
            file: t.storyFile,
            title: t.title,
            project: "",
          }))
        : execution.source === "product-e2e"
          ? journey.playwrightTargets.map((t) => ({
              id: t.id,
              file: t.file,
              title: t.title,
              project: t.project,
            }))
          : journey.jestTargets.map((t) => ({
              id: t.id,
              file: t.file,
              title: t.file,
              project: "jest",
            }))

    for (const target of targets) {
      results.push({
        executionKey: execution.executionKey,
        journeyId: journey.id,
        source: execution.source,
        targetId: target.id,
        project: target.project,
        testId: "",
        file: target.file,
        title: target.title,
        selectionStatus,
        expectedStatus: "passed",
        outcome,
        gateConclusion:
          execution.triggerStatus === "path-filtered"
            ? "not-triggered (path filter)"
            : execution.conclusion,
        attempts: [],
      })
    }
  }

  return { caseResults: results, hits: 0, misses: results.length }
}

export function sanitizeExecutionFilename(executionKey) {
  return String(executionKey).replace(/[^a-zA-Z0-9._-]+/g, "_")
}

export function atomicWriteFile(targetPath, content) {
  mkdirSync(path.dirname(targetPath), { recursive: true })
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmpPath, content, "utf8")
  renameSync(tmpPath, targetPath)
}

/**
 * Persist one normalized execution snapshot (execution + caseResults + sourceErrors)
 * under `<cacheDir>/executions/` idempotently.
 */
export function storeExecutionSnapshot(cacheDir, snapshot) {
  const validatedExecution = executionSchema.parse(snapshot.execution)
  const dir = path.join(cacheDir, "executions")
  mkdirSync(dir, { recursive: true })
  const filename = `${sanitizeExecutionFilename(validatedExecution.executionKey)}.json`
  const payload = {
    schemaVersion: SCHEMA_VERSION,
    execution: validatedExecution,
    caseResults: snapshot.caseResults ?? [],
    sourceErrors: snapshot.sourceErrors ?? [],
    parsedArtifacts: Number(snapshot.parsedArtifacts ?? 1),
    hits: Number(snapshot.hits ?? 0),
    misses: Number(snapshot.misses ?? 0),
  }
  atomicWriteFile(path.join(dir, filename), JSON.stringify(payload, null, 2))
  return path.join(dir, filename)
}

/**
 * Rebuild `.cache/playground/index.json` atomically from the checked-in catalog,
 * local Storybook index (if built), and all persisted execution snapshots.
 * Corrupted snapshots are isolated into `sourceErrors` without wiping healthy ones.
 */
export function rebuildIndex({
  repoRoot,
  cacheDir = path.resolve(repoRoot, DEFAULT_CACHE_DIR),
  catalogPath = DEFAULT_CATALOG_PATH,
  maxBytes = MAX_INDEX_BYTES,
}) {
  const started = Date.now()
  const catalog = loadCatalog(catalogPath)
  const storybookCatalog = inspectStorybookCatalog(catalog, repoRoot)
  const execDir = path.join(cacheDir, "executions")

  const executionsByKey = new Map()
  const caseResults = []
  const sourceErrors = []
  let parsedArtifacts = 0
  let mappedHits = 0
  let mappedMisses = 0
  let untriggeredSources = 0
  let partialExecutions = 0

  if (existsSync(execDir)) {
    const files = readdirSync(execDir)
      .filter((name) => name.endsWith(".json") && !name.includes(".tmp."))
      .sort()

    for (const file of files) {
      const fullPath = path.join(execDir, file)
      try {
        const snapshot = parseBoundedJson(readFileSync(fullPath, "utf8"))
        if (snapshot?.schemaVersion !== SCHEMA_VERSION) {
          sourceErrors.push({
            source: file,
            reasonCode: "unsupported-version",
            message: `Unsupported execution snapshot schemaVersion: ${String(snapshot?.schemaVersion)}`,
            at: new Date().toISOString(),
          })
          continue
        }
        const execution = executionSchema.parse(snapshot.execution)
        const dedupeKey =
          execution.runId && execution.runAttempt
            ? `${execution.source}:${execution.runId}:${execution.runAttempt}:${execution.contentDigest}`
            : execution.executionKey
        if (executionsByKey.has(dedupeKey)) continue
        executionsByKey.set(dedupeKey, execution)
        if (execution.triggerStatus === "path-filtered") untriggeredSources += 1
        if (execution.completeness === "partial") partialExecutions += 1
        parsedArtifacts += Number(snapshot.parsedArtifacts ?? 0)
        mappedHits += Number(snapshot.hits ?? 0)
        mappedMisses += Number(snapshot.misses ?? 0)
        if (Array.isArray(snapshot.caseResults)) caseResults.push(...snapshot.caseResults)
        if (Array.isArray(snapshot.sourceErrors)) sourceErrors.push(...snapshot.sourceErrors)
      } catch (error) {
        sourceErrors.push({
          source: file,
          reasonCode: error instanceof SyntaxError ? "invalid-json" : "invalid-schema",
          message: sanitizeErrorSummary(
            error instanceof Error ? error.message : String(error),
            260
          ),
          at: new Date().toISOString(),
        })
      }
    }
  }

  const executions = [...executionsByKey.values()].sort((a, b) =>
    String(b.createdAt).localeCompare(String(a.createdAt))
  )

  const priorHistory = loadPersistedHistory(cacheDir)
  const history = buildStabilityHistory({
    executions,
    caseResults,
    priorSeries: priorHistory,
  })
  if (history.length > 0) savePersistedHistory(cacheDir, history)
  const systemHealth = existsSync(path.join(repoRoot, "tests/e2e"))
    ? auditE2eSystem({ repoRoot, catalogPath })
    : null

  const rawIndex = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    truncated: false,
    truncationReason: "",
    catalog,
    storybookCatalog,
    executions,
    caseResults,
    sourceErrors,
    history,
    systemHealth,
    stats: {
      durationMs: Math.max(0, Date.now() - started),
      parsedArtifacts,
      mappedHits,
      mappedMisses,
      untriggeredSources,
      partialExecutions,
      indexBytes: 0,
    },
  }

  const { index, json } = finalizePlaygroundIndex(rawIndex, maxBytes)
  const indexPath = path.join(cacheDir, "index.json")
  atomicWriteFile(indexPath, json)
  return { index, indexPath }
}
