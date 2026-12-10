import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  adaptJestJUnit,
  adaptPlaywrightReport,
  adaptUntriggeredSource,
  inspectStorybookCatalog,
  loadCatalog,
  rebuildIndex,
  storeExecutionSnapshot,
} from "./adapters.mjs"

function sampleExecution(overrides = {}) {
  return {
    executionKey: "ci:product-e2e:1001:1",
    origin: "ci",
    source: "product-e2e",
    triggerStatus: "triggered",
    revisionVerified: true,
    revisionNote: "",
    repository: "cognia-labs/cognia",
    workflowName: "CI/CD Pipeline",
    prNumber: 42,
    prHeadSha: "deadbeef1234",
    testedSha: "deadbeef1234",
    buildSha: "deadbeef1234",
    worktreeDirty: false,
    mode: "ci-static",
    runId: 1001,
    runAttempt: 1,
    runUrl: "https://github.com/cognia-labs/cognia/actions/runs/1001",
    conclusion: "failure",
    completeness: "complete",
    completenessNote: "",
    contentDigest: "sha256:abcd",
    createdAt: "2026-12-05T02:00:00.000Z",
    expiresAt: "2026-12-19T02:00:00.000Z",
    ...overrides,
  }
}

test("adaptPlaywrightReport matches playground-case annotation, preserves flaky attempts and trace proof", () => {
  const catalog = loadCatalog()
  const execution = sampleExecution()
  const rawReport = {
    suites: [
      {
        title: "web/standalone-chat.spec.ts",
        file: "web/standalone-chat.spec.ts",
        suites: [
          {
            title: "web — standalone chat",
            specs: [
              {
                id: "spec-chat-1",
                title: "@smoke @critical sends, streams, and restores a browser-native turn",
                file: "web/standalone-chat.spec.ts",
                tests: [
                  {
                    projectName: "chromium",
                    expectedStatus: "passed",
                    status: "flaky",
                    annotations: [
                      { type: "playground-case", description: "web-chat.send-and-restore" },
                    ],
                    results: [
                      {
                        retry: 0,
                        status: "failed",
                        duration: 5100,
                        error: { message: "Timed out waiting for Send button" },
                        steps: [
                          {
                            title: "Send message and wait for streamed reply",
                            duration: 4800,
                            error: { message: "Timed out waiting for Send button" },
                          },
                        ],
                        attachments: [
                          {
                            name: "trace",
                            contentType: "application/zip",
                            path: "/nonexistent/trace.zip",
                          },
                        ],
                      },
                      {
                        retry: 1,
                        status: "passed",
                        duration: 2400,
                        steps: [
                          { title: "Send message and wait for streamed reply", duration: 1500 },
                        ],
                        attachments: [],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  }

  const adapted = adaptPlaywrightReport({
    catalog,
    rawReport,
    execution,
    reportArtifactMeta: {
      artifactId: 99,
      artifactName: "playwright-report",
      availability: "downloadable",
      remoteUrl: "https://github.com/cognia-labs/cognia/actions/runs/1001",
      expiresAt: "2026-12-19T02:00:00.000Z",
    },
  })

  assert.equal(adapted.hits, 1)
  assert.equal(adapted.caseResults.length, 23)
  const cr = adapted.caseResults.find((c) => c.targetId === "web-chat.send-and-restore")
  assert.equal(cr.outcome, "flaky")
  assert.equal(cr.gateConclusion, "gate-failed (failOnFlakyTests)")
  assert.equal(cr.attempts.length, 2)
  assert.equal(cr.attempts[0].hasTrace, true)
  assert.equal(cr.attempts[0].steps[0].title, "Send message and wait for streamed reply")
  assert.equal(cr.attempts[1].hasTrace, false)
})

test("adaptPlaywrightReport maps Storybook stories via storybook-id annotation across projects", () => {
  const catalog = loadCatalog()
  const execution = sampleExecution({
    executionKey: "ci:storybook:2002:1",
    source: "storybook",
    workflowName: "Storybook",
    mode: "storybook-quality",
    runId: 2002,
    conclusion: "success",
  })
  const rawReport = {
    suites: [
      {
        title: "workshop.spec.ts",
        file: "workshop.spec.ts",
        specs: [
          {
            id: "sb-err",
            title:
              "@smoke @a11y chat-chatpane--error-state renders, completes play and passes WCAG",
            file: "workshop.spec.ts",
            tests: [
              {
                projectName: "en-light",
                status: "expected",
                annotations: [{ type: "storybook-id", description: "chat-chatpane--error-state" }],
                results: [{ retry: 0, status: "passed", duration: 850, attachments: [] }],
              },
              {
                projectName: "zh-dark",
                status: "expected",
                annotations: [{ type: "storybook-id", description: "chat-chatpane--error-state" }],
                results: [{ retry: 0, status: "passed", duration: 910, attachments: [] }],
              },
            ],
          },
        ],
      },
    ],
  }

  const adapted = adaptPlaywrightReport({ catalog, rawReport, execution })
  const errorResults = adapted.caseResults.filter((c) => c.targetId === "chat-error")
  assert.equal(errorResults.length, 2)
  assert.deepEqual(
    errorResults.map((c) => c.project),
    ["en-light", "zh-dark"]
  )
  const unselected = adapted.caseResults.filter((c) => c.selectionStatus === "tag-unselected")
  assert.equal(unselected.length, 23) // remaining 12 mapped Storybook targets absent in this fixture
})

test("adaptJestJUnit matches testsuite file path and distinguishes incremental-unselected", () => {
  const catalog = loadCatalog()
  const execution = sampleExecution({
    executionKey: "ci:jest:1001:1",
    source: "jest",
    mode: "jest-ci",
    conclusion: "success",
  })

  const matched = adaptJestJUnit({
    catalog,
    xmlDocuments: [
      `<testsuites><testsuite name="components/chat/chat-view.test.tsx" tests="2" failures="0">
        <testcase classname="ChatPane › empty" name="renders empty state" time="0.2"/>
        <testcase classname="ChatPane › stream" name="streams text" time="0.4"/>
      </testsuite></testsuites>`,
    ],
    execution,
  })
  assert.equal(matched.hits, 1)
  assert.equal(matched.caseResults[0].selectionStatus, "ran")
  assert.equal(matched.caseResults[0].outcome, "passed")
  assert.equal(matched.caseResults[0].attempts[0].steps.length, 2)

  const unselected = adaptJestJUnit({
    catalog,
    xmlDocuments: [
      `<testsuites><testsuite name="lib/other/util.test.ts" tests="1" failures="0">
        <testcase classname="util" name="works" time="0.1"/>
      </testsuite></testsuites>`,
    ],
    execution,
  })
  assert.equal(unselected.hits, 0)
  assert.equal(unselected.caseResults[0].selectionStatus, "incremental-unselected")
  assert.equal(unselected.caseResults[0].outcome, "unselected")
})

test("rebuildIndex isolates corrupted snapshots without losing valid sources and handles path-filtered sources", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "cognia-pg-adapters-"))
  try {
    const cacheDir = path.join(tempRoot, ".cache/playground")
    const catalog = loadCatalog()
    const sbExec = sampleExecution({
      executionKey: "ci:storybook:path-filtered:deadbeef",
      source: "storybook",
      triggerStatus: "path-filtered",
      conclusion: "not-triggered",
      completeness: "empty",
      runId: null,
      runAttempt: null,
      runUrl: null,
    })
    const adaptedSb = adaptUntriggeredSource({ catalog, execution: sbExec })
    storeExecutionSnapshot(cacheDir, {
      execution: sbExec,
      caseResults: adaptedSb.caseResults,
      parsedArtifacts: 0,
      hits: 0,
      misses: adaptedSb.misses,
    })

    // Write a corrupt snapshot alongside the valid one
    writeFileSync(path.join(cacheDir, "executions", "corrupt.json"), "{broken json", "utf8")

    const { index } = rebuildIndex({ repoRoot: tempRoot, cacheDir })
    assert.equal(index.executions.length, 1)
    assert.equal(index.executions[0].triggerStatus, "path-filtered")
    assert.equal(index.stats.untriggeredSources, 1)
    assert.equal(index.sourceErrors.length, 1)
    assert.equal(index.sourceErrors[0].reasonCode, "invalid-json")
    assert.equal(index.storybookCatalog.available, false)

    // Verify inspectStorybookCatalog detects valid index.json
    const sbDir = path.join(tempRoot, ".cache/storybook-static")
    mkdirSync(sbDir, { recursive: true })
    writeFileSync(
      path.join(sbDir, "index.json"),
      JSON.stringify({
        entries: {
          "chat-chatpane--empty-state": {
            id: "chat-chatpane--empty-state",
            type: "story",
            tags: ["quality"],
          },
          "chat-chatpane--conversation": {
            id: "chat-chatpane--conversation",
            type: "story",
            tags: ["quality"],
          },
          "chat-chatpane--error-state": {
            id: "chat-chatpane--error-state",
            type: "story",
            tags: ["quality"],
          },
        },
      }),
      "utf8"
    )
    const sbCatalog = inspectStorybookCatalog(catalog, tempRoot)
    assert.equal(sbCatalog.available, true)
    assert.equal(sbCatalog.storyStatuses["chat-chatpane--error-state"].qualityTagged, true)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test("adaptPlaywrightReport handles expected-failure, interrupted, shard-missing, and Storybook visual targets", () => {
  const catalog = loadCatalog()
  const partialExec = sampleExecution({ completeness: "partial" })
  const e2eAdapted = adaptPlaywrightReport({
    catalog,
    execution: partialExec,
    rawReport: {
      suites: [
        {
          title: "goals/goal-lifecycle.spec.ts",
          file: "goals/goal-lifecycle.spec.ts",
          specs: [
            {
              id: "g-1",
              title: "@critical creates, pauses, restores, resumes, and stops a goal",
              file: "goals/goal-lifecycle.spec.ts",
              tests: [
                {
                  projectName: "chromium",
                  expectedStatus: "failed",
                  status: "expected",
                  annotations: [{ type: "playground-case", description: "goals.lifecycle" }],
                  results: [{ retry: 0, status: "failed", duration: 900, attachments: [] }],
                },
              ],
            },
          ],
        },
        {
          title: "browser/web-preview.spec.ts",
          file: "browser/web-preview.spec.ts",
          specs: [
            {
              id: "b-1",
              title: "@smoke opens an actual iframe and exposes the shared engine selector",
              file: "browser/web-preview.spec.ts",
              tests: [
                {
                  projectName: "chromium",
                  expectedStatus: "passed",
                  status: "unexpected",
                  annotations: [{ type: "playground-case", description: "browser.web-preview" }],
                  results: [{ retry: 0, status: "interrupted", duration: 300, attachments: [] }],
                },
              ],
            },
          ],
        },
      ],
    },
  })

  const goal = e2eAdapted.caseResults.find((c) => c.targetId === "goals.lifecycle")
  assert.equal(goal.outcome, "expected-failure")
  const preview = e2eAdapted.caseResults.find((c) => c.targetId === "browser.web-preview")
  assert.equal(preview.outcome, "interrupted")
  const missing = e2eAdapted.caseResults.find((c) => c.targetId === "web-chat.send-and-restore")
  assert.equal(missing.selectionStatus, "shard-missing")

  const sbExec = sampleExecution({
    executionKey: "ci:sb:vis:1",
    source: "storybook",
    mode: "storybook-quality",
  })
  const sbVisual = adaptPlaywrightReport({
    catalog,
    execution: sbExec,
    rawReport: {
      suites: [
        {
          title: "workshop.spec.ts",
          file: "workshop.spec.ts",
          specs: [
            {
              id: "vis-1",
              title: "@visual deterministic loading tokens and primitives",
              file: "workshop.spec.ts",
              tests: [
                {
                  projectName: "en-light",
                  status: "expected",
                  results: [{ retry: 0, status: "passed", duration: 400, attachments: [] }],
                },
              ],
            },
          ],
        },
      ],
    },
  })
  const vis = sbVisual.caseResults.find((c) => c.targetId === "storybook-loading-visual")
  assert.ok(vis)
  assert.equal(vis.outcome, "passed")
})
