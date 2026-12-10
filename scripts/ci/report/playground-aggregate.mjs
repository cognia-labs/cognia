#!/usr/bin/env node
/**
 * Stage-2 CI Journey Playground aggregator (called from `.github/workflows/report.yml`).
 *
 * Delegates all workflow/artifact/manifest collection to the shared
 * `collectCiEvidence` engine in `scripts/dev/playground/github.mjs` so P1 local
 * pulls and P2 CI aggregation never drift.
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Command } from "commander"
import { DEFAULT_CATALOG_PATH } from "../../dev/playground/adapters.mjs"
import { collectCiEvidence, ghJsonWithRetry } from "../../dev/playground/github.mjs"
import { execCommand } from "../../dev/playground/runner.mjs"
import { atomicWriteFile, sanitizeErrorSummary } from "../../dev/playground/schema.mjs"
import { selectDefaultAttempt } from "../../dev/playground/ui/model.mjs"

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
    const journeyCases = index.caseResults.filter((c) => c.journeyId === journey.id)
    if (journeyCases.length === 0) continue
    lines.push(`### Journey: ${escapeMdCell(journey.title)} (\`${escapeMdCell(journey.id)}\`)`, "")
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
  ghExec = execCommand,
}) {
  if (!repository || !headSha) {
    throw new Error("Both --repo and --head-sha are required for CI playground aggregation.")
  }

  let changedFiles = []
  let prUrl = null
  if (prNumber) {
    try {
      const prPayload = await ghJsonWithRetry(
        ["api", `repos/${repository}/pulls/${prNumber}/files?per_page=100`],
        repoRoot,
        ghExec
      )
      if (Array.isArray(prPayload)) changedFiles = prPayload.map((f) => String(f.filename ?? ""))
      prUrl = `https://github.com/${repository}/pull/${prNumber}`
    } catch {
      // Non-fatal: fall back to unknown path-filter status
    }
  }

  const { index, indexPath } = await collectCiEvidence({
    repoRoot,
    cacheDir,
    catalogPath,
    repository,
    headSha,
    prNumber,
    prUrl,
    changedFiles,
    withReports: false,
    ghExec,
  })

  if (outIndex && path.resolve(outIndex) !== path.resolve(indexPath)) {
    atomicWriteFile(outIndex, readFileSync(indexPath, "utf8"))
  }

  const markdown = renderPlaygroundSummary(index, { prNumber, headSha, triggeringWorkflow })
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

function createAggregateCli() {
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
