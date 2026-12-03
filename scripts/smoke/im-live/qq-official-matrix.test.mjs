import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  MATRIX_SCHEMA,
  QQ_ACCEPTANCE_SCENARIOS,
  VERDICT,
  runQQAcceptanceMatrix,
  writeQQMatrixReport,
} from "./qq-official-matrix.mjs"

test("QQ acceptance matrix covers all 8 canonical real-QQ scenarios and reports missing grants honestly", async () => {
  assert.equal(QQ_ACCEPTANCE_SCENARIOS.length, 8)
  const report = await runQQAcceptanceMatrix({ grants: [] })
  assert.equal(report.schema, MATRIX_SCHEMA)
  assert.equal(report.platform, "qq-official")
  assert.equal(report.overall, VERDICT.SKIPPED_REQUIRES_GRANT)
  assert.equal(report.counts.total, 8)
  assert.equal(report.counts.passed, 0)
  assert.equal(report.counts.failed, 0)
  assert.equal(report.counts.skippedRequiresGrant, 8)
  assert.ok(report.scenarios.every((s) => s.missingGrants.length > 0))
})

test("QQ acceptance matrix runs granted probes, redacts QQBot secrets, and writes structured evidence", async () => {
  const allGrants = [...new Set(QQ_ACCEPTANCE_SCENARIOS.flatMap((s) => s.requiredGrants))]
  const secret = "super-secret-qq-app-token-9999"
  const probes = Object.fromEntries(
    QQ_ACCEPTANCE_SCENARIOS.map((spec) => [
      spec.id,
      async () => ({
        ok: true,
        summary: `${spec.id} verified with Authorization: QQBot ${secret}`,
        evidence: {
          scenarioId: spec.id,
          headerEcho: `QQBot ${secret}`,
          clientSecretEcho: secret,
        },
      }),
    ])
  )

  const report = await runQQAcceptanceMatrix({
    grants: allGrants,
    probes,
    secrets: { qqClientSecret: secret },
  })
  assert.equal(report.overall, VERDICT.PASS)
  assert.equal(report.counts.passed, 8)
  assert.equal(report.counts.failed, 0)
  assert.equal(report.counts.skippedRequiresGrant, 0)

  const serialized = JSON.stringify(report)
  assert.equal(serialized.includes(secret), false, "secrets must never appear in matrix reports")
  assert.ok(serialized.includes("«qqClientSecret»"))

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "qq-matrix-"))
  try {
    const outPath = path.join(tmpDir, "qq-report.json")
    await writeQQMatrixReport(outPath, report)
    const disk = JSON.parse(await readFile(outPath, "utf8"))
    assert.equal(disk.overall, VERDICT.PASS)
    assert.equal(disk.counts.passed, 8)
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
})

test("QQ acceptance matrix surfaces probe failures and scrubs leaked tokens in thrown errors", async () => {
  const leaked = "QQBot liveAccessToken1234567890"
  const report = await runQQAcceptanceMatrix({
    scenarios: ["c2c-stream-finalization", "message-recall"],
    grants: ["qq.sandbox.c2c_stream", "qq.sandbox.recall"],
    probes: {
      "c2c-stream-finalization": async () => ({
        ok: false,
        error: `stream_messages rejected with ${leaked}`,
      }),
      "message-recall": async () => {
        throw new Error(`DELETE failed: ${leaked}`)
      },
    },
  })
  assert.equal(report.overall, VERDICT.FAIL)
  assert.equal(report.counts.failed, 2)
  const serialized = JSON.stringify(report)
  assert.equal(serialized.includes("liveAccessToken1234567890"), false)
  assert.ok(serialized.includes("QQBot «redacted»"))
})

test("QQ acceptance matrix rejects unknown scenario IDs", async () => {
  await assert.rejects(
    runQQAcceptanceMatrix({ scenarios: ["nonexistent-scenario"] }),
    /Unknown QQ acceptance scenario/
  )
})
