#!/usr/bin/env node
/**
 * Expanded QQ Official Bot live sandbox acceptance matrix (QQ-10).
 *
 * Complements the two-turn client-visible text observer in `drivers/qq-official.mjs`
 * with structured, redacted acceptance probes across all major QQ Official capabilities:
 *   1. text-turns              — group/C2C text & quote turns
 *   2. group-passive-window    — 60-minute group passive window & 5/50 developer-admin opt-in
 *   3. group-to-c2c-reply      — group-to-sender private reply sharing group msg_id quota
 *   4. c2c-stream-finalization — C2C native stream_messages preview + input_state=10 + late fallback
 *   5. button-interaction      — INTERACTION_CREATE callback + PUT /interactions/{id} ACK + idempotency
 *   6. rich-media-inbound      — inbound attachment byte fidelity + outbound direct/chunked upload
 *   7. message-recall          — DELETE recall + 40064009 / 40064010 / 40064004 classification
 *   8. restart-recovery        — pre-ACK durable webhook journal replay & Gateway RESUME across restart
 *
 * Every scenario reports an honest verdict:
 *   - PASS                   — live probe executed and satisfied assertions
 *   - FAIL                   — live probe executed and failed (with redacted cause)
 *   - SKIPPED_REQUIRES_GRANT — required QQ sandbox grant or probe hook was not supplied
 */

import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createRedactor } from "./redact.mjs"

export const MATRIX_SCHEMA = "cognia.im-live.qq-matrix/1"

export const VERDICT = Object.freeze({
  PASS: "PASS",
  FAIL: "FAIL",
  SKIPPED_REQUIRES_GRANT: "SKIPPED_REQUIRES_GRANT",
})

/** Canonical QQ Official live sandbox acceptance catalog. */
export const QQ_ACCEPTANCE_SCENARIOS = Object.freeze([
  {
    id: "text-turns",
    title: "Group/C2C two-turn text and quote continuity",
    requiredGrants: ["qq.sandbox.messaging"],
  },
  {
    id: "group-passive-window",
    title: "Group 60-minute passive window and optional 50-reply developer-admin cap",
    requiredGrants: ["qq.sandbox.group"],
  },
  {
    id: "group-to-c2c-reply",
    title: "Group-to-sender private reply sharing group msg_id quota",
    requiredGrants: ["qq.sandbox.group", "qq.sandbox.c2c_friend"],
  },
  {
    id: "c2c-stream-finalization",
    title: "C2C native stream preview, input_state=10 completion, and late fallback",
    requiredGrants: ["qq.sandbox.c2c_stream"],
  },
  {
    id: "button-interaction",
    title: "Native keyboard INTERACTION_CREATE ACK and redelivery idempotency",
    requiredGrants: ["qq.sandbox.interaction"],
  },
  {
    id: "rich-media-inbound",
    title: "Inbound image/doc/voice bytes and outbound direct/chunked upload",
    requiredGrants: ["qq.sandbox.media"],
  },
  {
    id: "message-recall",
    title: "Attributable message recall and 40064009/40064010/40064004 error classification",
    requiredGrants: ["qq.sandbox.recall"],
  },
  {
    id: "restart-recovery",
    title: "Durable pre-ACK webhook journal replay and Gateway RESUME across restart",
    requiredGrants: ["qq.sandbox.host_control"],
  },
])

const SCENARIO_BY_ID = new Map(QQ_ACCEPTANCE_SCENARIOS.map((s) => [s.id, s]))

/** Scrub QQBot bearer headers and registered credentials from arbitrary evidence. */
export function createQQMatrixRedactor(secrets = {}) {
  const redactor = createRedactor()
  for (const [label, value] of Object.entries(secrets)) {
    if (typeof value === "string" && value.length >= 8) {
      redactor.register(value, label)
    }
  }
  const scrubQQBot = (value) => {
    if (typeof value === "string") {
      return redactor
        .redactString(value)
        .replace(/\bQQBot\s+[A-Za-z0-9._~+/=-]{8,}/gi, "QQBot «redacted»")
    }
    if (Array.isArray(value)) return value.map(scrubQQBot)
    if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
      const out = {}
      for (const [k, v] of Object.entries(value)) out[k] = scrubQQBot(v)
      return out
    }
    return redactor.redact(value)
  }
  return {
    register: redactor.register,
    redact: scrubQQBot,
  }
}

/**
 * Run the QQ Official live acceptance matrix.
 *
 * @param {object} options
 * @param {string[]} [options.scenarios]      Subset of scenario IDs to execute (defaults to all 8).
 * @param {string[] | Set<string>} [options.grants]  Explicit live QQ sandbox grants available.
 * @param {Record<string, (ctx: object) => Promise<object>>} [options.probes]
 *        Scenario probe callbacks. Each returns `{ ok: boolean, summary?: string, evidence?: object }`.
 * @param {Record<string, string>} [options.secrets] Credentials to register in the redactor.
 * @param {() => number} [options.now]
 */
export async function runQQAcceptanceMatrix({
  scenarios,
  grants = [],
  probes = {},
  secrets = {},
  now = Date.now,
} = {}) {
  const startedAt = now()
  const grantSet = new Set(grants)
  const redactor = createQQMatrixRedactor(secrets)

  const selectedIds = scenarios?.length
    ? scenarios
    : QQ_ACCEPTANCE_SCENARIOS.map((scenario) => scenario.id)
  for (const id of selectedIds) {
    if (!SCENARIO_BY_ID.has(id)) {
      throw new Error(`Unknown QQ acceptance scenario: ${id}`)
    }
  }

  const results = []
  for (const id of selectedIds) {
    const spec = SCENARIO_BY_ID.get(id)
    const missingGrants = spec.requiredGrants.filter((grant) => !grantSet.has(grant))
    const probe = probes[id]
    const scenarioStart = now()

    if (missingGrants.length > 0 || typeof probe !== "function") {
      results.push({
        id: spec.id,
        title: spec.title,
        verdict: VERDICT.SKIPPED_REQUIRES_GRANT,
        durationMs: now() - scenarioStart,
        missingGrants,
        reason:
          missingGrants.length > 0
            ? `Missing required live QQ sandbox grants: ${missingGrants.join(", ")}`
            : "No live probe runner supplied for this scenario",
      })
      continue
    }

    try {
      const outcome = await probe({ scenario: spec, grants: grantSet, now })
      const passed = outcome?.ok === true
      results.push({
        id: spec.id,
        title: spec.title,
        verdict: passed ? VERDICT.PASS : VERDICT.FAIL,
        durationMs: now() - scenarioStart,
        ...(outcome?.summary ? { summary: redactor.redact(String(outcome.summary)) } : {}),
        ...(outcome?.evidence ? { evidence: redactor.redact(outcome.evidence) } : {}),
        ...(!passed && outcome?.error ? { error: redactor.redact(outcome.error) } : {}),
      })
    } catch (err) {
      results.push({
        id: spec.id,
        title: spec.title,
        verdict: VERDICT.FAIL,
        durationMs: now() - scenarioStart,
        error: redactor.redact(err instanceof Error ? `${err.name}: ${err.message}` : String(err)),
      })
    }
  }

  const counts = {
    total: results.length,
    passed: results.filter((r) => r.verdict === VERDICT.PASS).length,
    failed: results.filter((r) => r.verdict === VERDICT.FAIL).length,
    skippedRequiresGrant: results.filter((r) => r.verdict === VERDICT.SKIPPED_REQUIRES_GRANT)
      .length,
  }
  const overall =
    counts.failed > 0
      ? VERDICT.FAIL
      : counts.passed > 0 && counts.skippedRequiresGrant === 0
        ? VERDICT.PASS
        : VERDICT.SKIPPED_REQUIRES_GRANT

  return {
    schema: MATRIX_SCHEMA,
    platform: "qq-official",
    startedAt,
    finishedAt: now(),
    overall,
    counts,
    scenarios: results,
  }
}

export async function writeQQMatrixReport(reportPath, report) {
  await mkdir(path.dirname(reportPath), { recursive: true })
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8")
  return reportPath
}

function parseCliArgs(argv) {
  let scenarios
  let reportPath
  let grants = []
  for (const arg of argv) {
    if (arg.startsWith("--scenarios=")) {
      scenarios = arg
        .slice("--scenarios=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    } else if (arg.startsWith("--grants=")) {
      grants = arg
        .slice("--grants=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    } else if (arg.startsWith("--report=")) {
      reportPath = arg.slice("--report=".length).trim()
    }
  }
  return { scenarios, grants, reportPath }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { scenarios, grants, reportPath } = parseCliArgs(process.argv.slice(2))
  const report = await runQQAcceptanceMatrix({ scenarios, grants })
  if (reportPath) {
    await writeQQMatrixReport(reportPath, report)
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  process.exitCode = report.overall === VERDICT.FAIL ? 1 : 0
}
