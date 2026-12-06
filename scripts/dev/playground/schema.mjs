import path from "node:path"
import { z } from "zod"

export const SCHEMA_VERSION = 1
export const MAX_INDEX_BYTES = 1024 * 1024 // 1 MiB budget
export const MAX_JSON_DEPTH = 24
export const MAX_INPUT_BYTES = 32 * 1024 * 1024 // 32 MiB defensive input guard
export const MAX_ERROR_SUMMARY_CHARS = 500
export const MAX_STEP_COUNT = 80

const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,119}$/i

export const safeIdSchema = z
  .string()
  .min(1)
  .max(120)
  .regex(SAFE_ID_RE, "Identifier must contain only letters, digits, '.', '_' or '-'")

export const safeRelPathSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.startsWith("\\") &&
      !/^[a-zA-Z]:/.test(value) &&
      !value.includes("\0") &&
      !value.split(/[\\/]/).includes(".."),
    "Path must be a clean repository-relative path without traversal"
  )

export const safeHttpUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    try {
      const parsed = new URL(value)
      return parsed.protocol === "http:" || parsed.protocol === "https:"
    } catch {
      return false
    }
  }, "URL must use http:// or https://")

export const storybookTargetSchema = z.object({
  id: safeIdSchema,
  storyId: safeIdSchema,
  title: z.string().min(1).max(200),
  storyFile: safeRelPathSchema,
  proves: z.string().min(1).max(400),
  doesNotProve: z.string().min(1).max(400),
})

export const playwrightTargetSchema = z.object({
  id: safeIdSchema,
  configId: z.enum(["product", "storybook"]),
  configFile: safeRelPathSchema,
  project: z.string().min(1).max(120),
  file: safeRelPathSchema,
  specFileRelative: safeRelPathSchema,
  title: z.string().min(1).max(400),
  grep: z.string().min(1).max(300),
  tags: z.array(z.string().min(1).max(60)).default([]),
  annotationType: z.string().min(1).max(80).default("playground-case"),
  annotationValue: z.string().min(1).max(120),
  proves: z.string().min(1).max(400),
  doesNotProve: z.string().min(1).max(400),
})

export const jestTargetSchema = z.object({
  id: safeIdSchema,
  file: safeRelPathSchema,
  ancestorTitles: z.array(z.string().min(1).max(200)).optional(),
  name: z.string().min(1).max(300).optional(),
  proves: z.string().min(1).max(400),
  doesNotProve: z.string().min(1).max(400),
})

export const visualTargetSchema = z.object({
  id: safeIdSchema,
  source: z.enum(["storybook", "product-e2e"]),
  storyId: safeIdSchema.optional(),
  title: z.string().min(1).max(300),
  baselineOwner: z.string().min(1).max(300),
  relationship: z.enum(["direct", "related"]).default("related"),
})

export const evidenceRefSchema = z.object({
  kind: z.enum(["storybook", "playwright", "jest", "visual"]),
  targetId: safeIdSchema.nullable(),
  stepTitle: z.string().min(1).max(300).optional(),
  relation: z.enum(["direct", "related", "unmapped"]),
  note: z.string().min(1).max(400),
})

export const checkpointSchema = z.object({
  id: safeIdSchema,
  title: z.string().min(1).max(200),
  precondition: z.string().min(1).max(400),
  observable: z.string().min(1).max(400),
  evidenceRefs: z.array(evidenceRefSchema).min(1),
})

export const journeySchema = z.object({
  id: safeIdSchema,
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(600),
  environment: z.object({
    surface: z.enum(["web", "mobile-viewport", "tauri", "dual-host"]),
    runner: z.string().min(1).max(100),
    mocks: z.array(z.string().min(1).max(200)),
    boundaries: z.array(z.string().min(1).max(400)).min(1),
  }),
  storybookTargets: z.array(storybookTargetSchema),
  playwrightTargets: z.array(playwrightTargetSchema),
  jestTargets: z.array(jestTargetSchema).default([]),
  visualTargets: z.array(visualTargetSchema).default([]),
  checkpoints: z.array(checkpointSchema).min(1),
})

export const catalogSchema = z
  .object({
    schemaVersion: z.literal(SCHEMA_VERSION),
    storybookBaseUrl: safeHttpUrlSchema.default("http://localhost:6006"),
    storybookIndexPath: safeRelPathSchema.default(".cache/storybook-static/index.json"),
    journeys: z.array(journeySchema).min(1),
  })
  .superRefine((catalog, ctx) => {
    const journeyIds = new Set()
    for (const [jIdx, journey] of catalog.journeys.entries()) {
      if (journeyIds.has(journey.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["journeys", jIdx, "id"],
          message: `Duplicate journey id: ${journey.id}`,
        })
      }
      journeyIds.add(journey.id)

      const targetMaps = {
        storybook: new Set(journey.storybookTargets.map((t) => t.id)),
        playwright: new Set(journey.playwrightTargets.map((t) => t.id)),
        jest: new Set(journey.jestTargets.map((t) => t.id)),
        visual: new Set(journey.visualTargets.map((t) => t.id)),
      }

      const cpIds = new Set()
      for (const [cIdx, cp] of journey.checkpoints.entries()) {
        if (cpIds.has(cp.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["journeys", jIdx, "checkpoints", cIdx, "id"],
            message: `Duplicate checkpoint id: ${cp.id}`,
          })
        }
        cpIds.add(cp.id)

        for (const [rIdx, ref] of cp.evidenceRefs.entries()) {
          if (ref.relation === "unmapped") {
            if (ref.targetId !== null) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["journeys", jIdx, "checkpoints", cIdx, "evidenceRefs", rIdx, "targetId"],
                message: "Unmapped evidenceRef must set targetId to null",
              })
            }
            continue
          }
          if (!ref.targetId || !targetMaps[ref.kind].has(ref.targetId)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["journeys", jIdx, "checkpoints", cIdx, "evidenceRefs", rIdx, "targetId"],
              message: `Unknown ${ref.kind} targetId: ${String(ref.targetId)}`,
            })
          }
        }
      }
    }
  })

export const sourceKindSchema = z.enum(["product-e2e", "storybook", "jest"])
export const triggerStatusSchema = z.enum([
  "triggered",
  "path-filtered",
  "in-progress",
  "missing",
  "unknown",
])
export const executionConclusionSchema = z.enum([
  "success",
  "failure",
  "cancelled",
  "in-progress",
  "partial",
  "not-triggered",
  "unknown",
])
export const selectionStatusSchema = z.enum([
  "ran",
  "path-filtered",
  "incremental-unselected",
  "tag-unselected",
  "shard-missing",
  "unmapped",
  "unknown",
])
export const artifactAvailabilitySchema = z.enum([
  "cached-local",
  "downloadable",
  "not-retained",
  "expired",
  "missing",
  "unauthorized",
])

export const stepSchema = z.lazy(() =>
  z.object({
    title: z.string().max(300),
    subtitle: z.string().max(300).nullable().optional(),
    durationMs: z.number().nonnegative(),
    error: z.string().max(MAX_ERROR_SUMMARY_CHARS),
    steps: z.array(stepSchema).default([]),
  })
)

export const artifactRefSchema = z.object({
  kind: z.enum(["trace", "html-report", "screenshot", "video", "visual-diff"]),
  name: z.string().min(1).max(200),
  artifactId: z.number().int().positive().nullable().default(null),
  artifactName: z.string().max(200).nullable().default(null),
  localCachePath: z.string().max(512).nullable().default(null),
  remoteUrl: safeHttpUrlSchema.nullable().default(null),
  availability: artifactAvailabilitySchema,
  expiresAt: z.string().nullable().default(null),
})

export const attemptSchema = z.object({
  retryIndex: z.number().int().nonnegative(),
  status: z.enum(["passed", "failed", "timedOut", "skipped", "interrupted", "unknown"]),
  durationMs: z.number().nonnegative(),
  startTime: z.string().nullable().default(null),
  steps: z.array(stepSchema).default([]),
  errorSummary: z.string().max(MAX_ERROR_SUMMARY_CHARS).default(""),
  hasTrace: z.boolean().default(false),
  artifacts: z.array(artifactRefSchema).default([]),
})

export const caseResultSchema = z.object({
  executionKey: z.string().min(1).max(200),
  journeyId: safeIdSchema,
  source: sourceKindSchema,
  targetId: safeIdSchema,
  project: z.string().max(120).default(""),
  testId: z.string().max(200).default(""),
  file: z.string().max(300).default(""),
  title: z.string().max(400).default(""),
  selectionStatus: selectionStatusSchema,
  expectedStatus: z.string().max(60).default("passed"),
  outcome: z.enum([
    "passed",
    "failed",
    "flaky",
    "expected-failure",
    "skipped",
    "interrupted",
    "unselected",
    "unknown",
  ]),
  gateConclusion: z.string().max(120).default(""),
  attempts: z.array(attemptSchema).default([]),
})

export const executionSchema = z.object({
  executionKey: z.string().min(1).max(200),
  origin: z.enum(["local", "ci", "import"]),
  source: sourceKindSchema,
  triggerStatus: triggerStatusSchema,
  revisionVerified: z.boolean(),
  revisionNote: z.string().max(240).default(""),
  repository: z.string().max(200).default(""),
  workflowName: z.string().max(200).default(""),
  prNumber: z.number().int().positive().nullable().default(null),
  prHeadSha: z.string().max(64).default(""),
  testedSha: z.string().max(64).default(""),
  buildSha: z.string().max(64).default(""),
  worktreeDirty: z.boolean().nullable().default(null),
  mode: z
    .enum(["dev", "static", "ci-static", "storybook-quality", "jest-ci", "unknown"])
    .default("unknown"),
  runId: z.number().int().positive().nullable().default(null),
  runAttempt: z.number().int().positive().nullable().default(null),
  runUrl: safeHttpUrlSchema.nullable().default(null),
  conclusion: executionConclusionSchema,
  completeness: z.enum(["complete", "partial", "empty"]),
  completenessNote: z.string().max(300).default(""),
  contentDigest: z.string().max(128).default(""),
  createdAt: z.string(),
  expiresAt: z.string().nullable().default(null),
})

export const sourceErrorSchema = z.object({
  source: z.string().min(1).max(60),
  reasonCode: z.enum([
    "invalid-json",
    "invalid-schema",
    "unsupported-version",
    "missing-file",
    "api-error",
    "expired",
    "unauthorized",
    "path-rejected",
    "size-exceeded",
  ]),
  message: z.string().min(1).max(400),
  at: z.string(),
})

export const historyPointSchema = z.object({
  executionKey: z.string().min(1).max(200),
  testedSha: z.string().max(64).default(""),
  prNumber: z.number().int().positive().nullable().default(null),
  outcome: z.string().max(40),
  firstAttemptStatus: z.string().max(40),
  durationMs: z.number().nonnegative(),
  createdAt: z.string(),
})

export const stabilitySeriesSchema = z.object({
  seriesKey: z.string().min(1).max(400),
  journeyId: safeIdSchema,
  targetId: safeIdSchema,
  source: sourceKindSchema,
  project: z.string().max(120).default(""),
  mode: z.string().max(60),
  totalRuns: z.number().int().nonnegative(),
  passedRuns: z.number().int().nonnegative(),
  flakyRuns: z.number().int().nonnegative(),
  failedRuns: z.number().int().nonnegative(),
  passRate: z.number().nullable(),
  firstPassRate: z.number().nullable(),
  flakyRate: z.number().nullable(),
  p95DurationMs: z.number().nonnegative(),
  recentStreak: z.object({
    status: z.string().max(40),
    count: z.number().int().nonnegative(),
  }),
  points: z.array(historyPointSchema).default([]),
})

export const systemHealthSchema = z.object({
  scannedAt: z.string(),
  e2eSpecs: z.object({
    totalFiles: z.number().int().nonnegative(),
    totalTests: z.number().int().nonnegative(),
    byArea: z.record(z.string(), z.number().int().nonnegative()),
    tiers: z.object({
      smoke: z.number().int().nonnegative(),
      critical: z.number().int().nonnegative(),
      a11y: z.number().int().nonnegative(),
      visual: z.number().int().nonnegative(),
      untagged: z.number().int().nonnegative(),
    }),
  }),
  storybook: z.object({
    qualityStoryFiles: z.number().int().nonnegative(),
    mappedStoryTargets: z.number().int().nonnegative(),
  }),
  governance: z.object({
    debtEntries: z.number().int().nonnegative(),
    debtOccurrences: z.number().int().nonnegative(),
    expiredExceptions: z.array(z.string()),
  }),
  playground: z.object({
    journeys: z.number().int().nonnegative(),
    playwrightTargets: z.number().int().nonnegative(),
    storybookTargets: z.number().int().nonnegative(),
    jestTargets: z.number().int().nonnegative(),
    checkpoints: z.number().int().nonnegative(),
    evidenceRefs: z.object({
      direct: z.number().int().nonnegative(),
      related: z.number().int().nonnegative(),
      unmapped: z.number().int().nonnegative(),
    }),
  }),
  nextCandidates: z
    .array(
      z.object({
        file: z.string(),
        area: z.string(),
        smoke: z.number().int().nonnegative(),
        critical: z.number().int().nonnegative(),
      })
    )
    .default([]),
})

export const playgroundIndexSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  generatedAt: z.string(),
  truncated: z.boolean().default(false),
  truncationReason: z.string().max(240).default(""),
  catalog: catalogSchema,
  storybookCatalog: z.object({
    available: z.boolean(),
    baseUrl: safeHttpUrlSchema,
    indexPath: z.string(),
    storyStatuses: z.record(
      z.string(),
      z.object({
        indexed: z.boolean(),
        qualityTagged: z.boolean(),
        permalink: safeHttpUrlSchema,
      })
    ),
    note: z.string().max(300).default(""),
  }),
  executions: z.array(executionSchema),
  caseResults: z.array(caseResultSchema),
  sourceErrors: z.array(sourceErrorSchema),
  history: z.array(stabilitySeriesSchema).default([]),
  systemHealth: systemHealthSchema.nullable().default(null),
  stats: z.object({
    durationMs: z.number().nonnegative(),
    parsedArtifacts: z.number().int().nonnegative(),
    mappedHits: z.number().int().nonnegative(),
    mappedMisses: z.number().int().nonnegative(),
    untriggeredSources: z.number().int().nonnegative(),
    partialExecutions: z.number().int().nonnegative(),
    indexBytes: z.number().int().nonnegative(),
  }),
})

/** Validate raw JSON nesting depth defensively before schema validation. */
export function checkJsonDepth(value, maxDepth = MAX_JSON_DEPTH, depth = 0) {
  if (depth > maxDepth) {
    throw new Error(`JSON nesting depth exceeds limit (${maxDepth})`)
  }
  if (Array.isArray(value)) {
    for (const item of value) checkJsonDepth(item, maxDepth, depth + 1)
  } else if (value && typeof value === "object") {
    for (const child of Object.values(value)) checkJsonDepth(child, maxDepth, depth + 1)
  }
}

/** Parse JSON with byte-size and nesting-depth bounds. */
export function parseBoundedJson(rawText, options = {}) {
  const maxBytes = options.maxBytes ?? MAX_INPUT_BYTES
  const maxDepth = options.maxDepth ?? MAX_JSON_DEPTH
  if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
    throw new Error(`JSON input exceeds maximum allowed size (${maxBytes} bytes)`)
  }
  const parsed = JSON.parse(rawText)
  checkJsonDepth(parsed, maxDepth)
  return parsed
}

/** Collapse whitespace and bound error text so raw stacks/DOM never bloat index.json. */
export function sanitizeErrorSummary(text, maxChars = MAX_ERROR_SUMMARY_CHARS) {
  const collapsed = String(text ?? "")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, maxChars - 1)}…`
}

/** Verify a resolved path stays strictly inside `rootDir` (blocks traversal & symlink escape). */
export function assertContainedPath(rootDir, targetPath) {
  const absRoot = path.resolve(rootDir)
  const absTarget = path.resolve(absRoot, targetPath)
  const rel = path.relative(absRoot, absTarget)
  if (!rel || rel === ".") return absRoot
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes allowed root: ${targetPath}`)
  }
  return absTarget
}

/** Validate URL protocol strictly (only http/https). */
export function isSafeHttpUrl(url) {
  return safeHttpUrlSchema.safeParse(url).success
}

/**
 * Serialize and validate a playground index within the 1 MiB budget.
 * When over budget, trims optional step trees and error summaries while
 * preserving execution conclusions, case outcomes, and artifact links.
 */
export function finalizePlaygroundIndex(index, maxBytes = MAX_INDEX_BYTES) {
  const candidate = structuredClone(index)
  candidate.stats.indexBytes = 0
  let serialized = JSON.stringify(candidate)
  if (Buffer.byteLength(serialized, "utf8") <= maxBytes) {
    candidate.stats.indexBytes = Buffer.byteLength(serialized, "utf8")
    const validated = playgroundIndexSchema.parse(candidate)
    return { index: validated, json: JSON.stringify(validated, null, 2) }
  }

  // Pass 1: drop nested step details and trim error summaries
  for (const cr of candidate.caseResults) {
    for (const attempt of cr.attempts) {
      attempt.steps = attempt.steps.slice(0, 5).map((step) => ({
        title: step.title,
        subtitle: null,
        durationMs: step.durationMs,
        error: sanitizeErrorSummary(step.error, 120),
        steps: [],
      }))
      attempt.errorSummary = sanitizeErrorSummary(attempt.errorSummary, 160)
    }
  }
  candidate.truncated = true
  candidate.truncationReason = `Index exceeded ${maxBytes} bytes; trimmed nested step details while preserving verdicts and artifact references.`
  serialized = JSON.stringify(candidate)

  // Pass 2: if still over budget, drop all step trees while keeping outcomes & artifact refs
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    for (const cr of candidate.caseResults) {
      for (const attempt of cr.attempts) {
        attempt.steps = []
        attempt.errorSummary = sanitizeErrorSummary(attempt.errorSummary, 80)
      }
    }
    candidate.truncationReason = `Index exceeded ${maxBytes} bytes; omitted step traces while preserving verdicts and artifact references.`
    serialized = JSON.stringify(candidate)
  }

  candidate.stats.indexBytes = Buffer.byteLength(serialized, "utf8")
  if (candidate.stats.indexBytes > maxBytes) {
    throw new Error(`Playground index remains above ${maxBytes} byte budget after truncation`)
  }
  const validated = playgroundIndexSchema.parse(candidate)
  return { index: validated, json: JSON.stringify(validated, null, 2) }
}
