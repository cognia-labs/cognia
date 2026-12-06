import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import {
  assertContainedPath,
  catalogSchema,
  checkJsonDepth,
  finalizePlaygroundIndex,
  isSafeHttpUrl,
  parseBoundedJson,
  sanitizeErrorSummary,
} from "./schema.mjs"

test("committed journeys.json satisfies catalogSchema", () => {
  const raw = readFileSync(new URL("./journeys.json", import.meta.url), "utf8")
  const parsed = catalogSchema.parse(JSON.parse(raw))
  assert.equal(parsed.schemaVersion, 1)
  assert.equal(parsed.journeys.length, 5)
  assert.equal(parsed.journeys[0].id, "web-chat.send-and-restore")
  assert.equal(parsed.journeys[0].storybookTargets.length, 3)
  assert.equal(parsed.journeys[0].playwrightTargets.length, 1)
  assert.equal(parsed.journeys[0].checkpoints.length, 4)
})

test("catalogSchema rejects dangling target references and path traversal", () => {
  const raw = JSON.parse(readFileSync(new URL("./journeys.json", import.meta.url), "utf8"))
  raw.journeys[0].checkpoints[0].evidenceRefs[0].targetId = "non-existent"
  assert.throws(() => catalogSchema.parse(raw), /Unknown storybook targetId/)

  const badPath = JSON.parse(readFileSync(new URL("./journeys.json", import.meta.url), "utf8"))
  badPath.journeys[0].playwrightTargets[0].file = "../etc/passwd"
  assert.throws(() => catalogSchema.parse(badPath), /without traversal/)
})

test("parseBoundedJson enforces size and nesting depth limits", () => {
  assert.throws(() => parseBoundedJson('{"a":1}', { maxBytes: 3 }), /maximum allowed size/)
  let deep = {}
  let cursor = deep
  for (let i = 0; i < 30; i += 1) {
    cursor.next = {}
    cursor = cursor.next
  }
  assert.throws(() => checkJsonDepth(deep, 10), /nesting depth exceeds limit/)
})

test("assertContainedPath blocks path traversal and isSafeHttpUrl blocks javascript URLs", () => {
  assert.throws(
    () => assertContainedPath("/tmp/playground", "../secret.txt"),
    /escapes allowed root/
  )
  assert.equal(
    assertContainedPath("/tmp/playground", "runs/exec-1/report.json"),
    "/tmp/playground/runs/exec-1/report.json"
  )
  assert.equal(isSafeHttpUrl("https://github.com/cognia-labs/cognia"), true)
  assert.equal(isSafeHttpUrl("http://localhost:6006/?path=/story/a--b"), true)
  assert.equal(isSafeHttpUrl("javascript:alert(1)"), false)
  assert.equal(isSafeHttpUrl("file:///etc/passwd"), false)
})

test("sanitizeErrorSummary strips ANSI codes and truncates cleanly", () => {
  const cleaned = sanitizeErrorSummary("\u001b[31mError:\u001b[0m\n  boom\t\tnow", 15)
  assert.equal(cleaned, "Error: boom now")
  const cut = sanitizeErrorSummary("a".repeat(40), 10)
  assert.equal(cut.length, 10)
  assert.ok(cut.endsWith("…"))
})

test("finalizePlaygroundIndex trims optional step trees when exceeding budget", () => {
  const catalog = catalogSchema.parse(
    JSON.parse(readFileSync(new URL("./journeys.json", import.meta.url), "utf8"))
  )
  const bigSteps = Array.from({ length: 40 }, (_, i) => ({
    title: `Step ${i} ${"x".repeat(120)}`,
    subtitle: null,
    durationMs: 10,
    error: "",
    steps: [
      { title: `Nested ${"y".repeat(120)}`, subtitle: null, durationMs: 5, error: "", steps: [] },
    ],
  }))
  const index = {
    schemaVersion: 1,
    generatedAt: "2026-12-05T00:00:00.000Z",
    truncated: false,
    truncationReason: "",
    catalog,
    storybookCatalog: {
      available: false,
      baseUrl: catalog.storybookBaseUrl,
      indexPath: catalog.storybookIndexPath,
      storyStatuses: {},
      note: "",
    },
    executions: [
      {
        executionKey: "local:product-e2e:1",
        origin: "local",
        source: "product-e2e",
        triggerStatus: "triggered",
        revisionVerified: true,
        revisionNote: "",
        repository: "",
        workflowName: "",
        prNumber: null,
        prHeadSha: "",
        testedSha: "abc123",
        buildSha: "abc123",
        worktreeDirty: false,
        mode: "static",
        runId: null,
        runAttempt: null,
        runUrl: null,
        conclusion: "failure",
        completeness: "complete",
        completenessNote: "",
        contentDigest: "sha256:1",
        createdAt: "2026-12-05T00:00:00.000Z",
        expiresAt: null,
      },
    ],
    caseResults: [
      {
        executionKey: "local:product-e2e:1",
        journeyId: "web-chat.send-and-restore",
        source: "product-e2e",
        targetId: "web-chat.send-and-restore",
        project: "chromium",
        testId: "spec-1",
        file: "web/standalone-chat.spec.ts",
        title: "test",
        selectionStatus: "ran",
        expectedStatus: "passed",
        outcome: "failed",
        gateConclusion: "failed",
        attempts: [
          {
            retryIndex: 0,
            status: "failed",
            durationMs: 1000,
            startTime: null,
            steps: bigSteps,
            errorSummary: "E".repeat(400),
            hasTrace: true,
            artifacts: [
              {
                kind: "trace",
                name: "trace",
                artifactId: null,
                artifactName: "playwright-report",
                localCachePath: null,
                remoteUrl: null,
                availability: "downloadable",
                expiresAt: null,
              },
            ],
          },
        ],
      },
    ],
    sourceErrors: [],
    stats: {
      durationMs: 5,
      parsedArtifacts: 1,
      mappedHits: 1,
      mappedMisses: 0,
      untriggeredSources: 0,
      partialExecutions: 0,
      indexBytes: 0,
    },
  }

  const rawBytes = Buffer.byteLength(JSON.stringify(index), "utf8")
  const result = finalizePlaygroundIndex(index, rawBytes - 2_000)
  assert.equal(result.index.truncated, true)
  assert.ok(result.index.truncationReason.includes("exceeded"))
  assert.equal(result.index.caseResults[0].attempts[0].hasTrace, true)
  assert.equal(result.index.caseResults[0].attempts[0].artifacts.length, 1)
})
