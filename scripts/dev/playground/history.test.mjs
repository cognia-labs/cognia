import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { buildStabilityHistory, loadPersistedHistory, savePersistedHistory } from "./history.mjs"

test("buildStabilityHistory strictly separates modes/projects and computes firstPassRate, flakyRate, p95 and streak", () => {
  const executions = [
    {
      executionKey: "ci:e2e:1:1",
      mode: "ci-static",
      revisionVerified: true,
      testedSha: "aaa",
      prNumber: 1,
      createdAt: "2026-12-01T00:00:00Z",
    },
    {
      executionKey: "ci:e2e:2:1",
      mode: "ci-static",
      revisionVerified: true,
      testedSha: "bbb",
      prNumber: 2,
      createdAt: "2026-12-02T00:00:00Z",
    },
    {
      executionKey: "ci:e2e:3:1",
      mode: "ci-static",
      revisionVerified: true,
      testedSha: "ccc",
      prNumber: 3,
      createdAt: "2026-12-03T00:00:00Z",
    },
    {
      executionKey: "local:e2e:4",
      mode: "dev",
      revisionVerified: true,
      testedSha: "ddd",
      prNumber: null,
      createdAt: "2026-12-04T00:00:00Z",
    },
    {
      executionKey: "import:unverified",
      mode: "ci-static",
      revisionVerified: false,
      testedSha: "",
      prNumber: null,
      createdAt: "2026-12-05T00:00:00Z",
    },
  ]
  const caseResults = [
    {
      executionKey: "ci:e2e:1:1",
      journeyId: "web-chat.send-and-restore",
      targetId: "web-chat.send-and-restore",
      source: "product-e2e",
      project: "chromium",
      selectionStatus: "ran",
      outcome: "passed",
      attempts: [{ status: "passed", durationMs: 2000 }],
    },
    {
      executionKey: "ci:e2e:2:1",
      journeyId: "web-chat.send-and-restore",
      targetId: "web-chat.send-and-restore",
      source: "product-e2e",
      project: "chromium",
      selectionStatus: "ran",
      outcome: "flaky",
      attempts: [
        { status: "failed", durationMs: 4000 },
        { status: "passed", durationMs: 2200 },
      ],
    },
    {
      executionKey: "ci:e2e:3:1",
      journeyId: "web-chat.send-and-restore",
      targetId: "web-chat.send-and-restore",
      source: "product-e2e",
      project: "chromium",
      selectionStatus: "ran",
      outcome: "failed",
      attempts: [{ status: "failed", durationMs: 5000 }],
    },
    {
      executionKey: "local:e2e:4",
      journeyId: "web-chat.send-and-restore",
      targetId: "web-chat.send-and-restore",
      source: "product-e2e",
      project: "chromium",
      selectionStatus: "ran",
      outcome: "passed",
      attempts: [{ status: "passed", durationMs: 9000 }],
    },
    {
      executionKey: "import:unverified",
      journeyId: "web-chat.send-and-restore",
      targetId: "web-chat.send-and-restore",
      source: "product-e2e",
      project: "chromium",
      selectionStatus: "ran",
      outcome: "passed",
      attempts: [{ status: "passed", durationMs: 100 }],
    },
  ]

  const series = buildStabilityHistory({ executions, caseResults })
  assert.equal(series.length, 2) // ci-static and dev separated; unverified excluded

  const ci = series.find((s) => s.mode === "ci-static")
  assert.equal(ci.totalRuns, 3)
  assert.equal(ci.passedRuns, 1)
  assert.equal(ci.flakyRuns, 1)
  assert.equal(ci.failedRuns, 1)
  assert.equal(ci.firstPassRate, 33.3)
  assert.equal(ci.flakyRate, 33.3)
  assert.equal(ci.p95DurationMs, 6200)
  assert.deepEqual(ci.recentStreak, { status: "failed", count: 1 })

  const dev = series.find((s) => s.mode === "dev")
  assert.equal(dev.totalRuns, 1)
  assert.equal(dev.firstPassRate, 100)
})

test("savePersistedHistory and loadPersistedHistory round-trip cleanly", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cognia-pg-hist-"))
  try {
    savePersistedHistory(dir, [
      {
        seriesKey: "j::t::product-e2e::chromium::ci-static",
        journeyId: "j",
        targetId: "t",
        source: "product-e2e",
        project: "chromium",
        mode: "ci-static",
        points: [
          {
            executionKey: "e1",
            outcome: "passed",
            firstAttemptStatus: "passed",
            durationMs: 1000,
            createdAt: "2026-12-01T00:00:00Z",
          },
        ],
      },
    ])
    const loaded = loadPersistedHistory(dir)
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0].points.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
