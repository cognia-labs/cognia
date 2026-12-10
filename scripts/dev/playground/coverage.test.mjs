import assert from "node:assert/strict"
import { test } from "node:test"
import { auditE2eSystem, formatCoverageReport } from "./coverage.mjs"

test("auditE2eSystem scans real repository E2E specs, quality stories, governance ledger, and 13 mapped journeys", () => {
  const report = auditE2eSystem({ repoRoot: process.cwd() })
  assert.ok(report.e2eSpecs.totalFiles >= 30)
  assert.ok(report.e2eSpecs.totalTests >= 50)
  assert.ok(report.storybook.qualityStoryFiles >= 39)
  assert.equal(report.governance.expiredExceptions.length, 0)
  assert.equal(report.playground.journeys, 13)
  assert.equal(report.playground.playwrightTargets, 23)
  assert.equal(report.playground.storybookTargets, 24)
  assert.equal(report.playground.jestTargets, 20)

  const formatted = formatCoverageReport(report)
  assert.ok(formatted.includes("Cognia E2E System Health & Journey Coverage"))
  assert.ok(formatted.includes("13 journeys"))
})
