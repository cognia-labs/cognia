#!/usr/bin/env node
/**
 * Generate and verify compact CI run manifests for Journey Playground P2.
 *
 * Subcommands:
 *   build-stamp     Write `.playground-build-stamp.json` inside `out/` during `build-e2e`.
 *   shard-meta      Write one shard's run metadata during `e2e` matrix execution.
 *   e2e-manifest    Merge shard metadata into a verified product-e2e manifest.
 *   storybook-meta  Write Storybook quality run manifest inside the uploaded report dir.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Command } from "commander"

export const MANIFEST_SCHEMA_VERSION = 1

export function normalizeExpectedShards(projects, shardsPerProject) {
  const expected = []
  for (const project of projects) {
    for (let shard = 1; shard <= shardsPerProject; shard += 1) {
      expected.push({ project, shard, totalShards: shardsPerProject })
    }
  }
  return expected
}

/**
 * Evaluate shard completeness and build/selection consistency across all
 * downloaded shard metadata files. Pure.
 */
export function evaluateE2eShards({
  shardRecords,
  expectedProjects = ["chromium", "mobile-pixel-7"],
  shardsPerProject = 2,
}) {
  const expected = normalizeExpectedShards(expectedProjects, shardsPerProject)
  const byKey = new Map()
  for (const record of shardRecords) {
    const key = `${record.project}:${record.shard}`
    const prev = byKey.get(key)
    if (!prev || Number(record.runAttempt ?? 1) >= Number(prev.runAttempt ?? 1)) {
      byKey.set(key, record)
    }
  }

  const missingShards = []
  const presentShards = []
  for (const slot of expected) {
    const key = `${slot.project}:${slot.shard}`
    const found = byKey.get(key)
    if (!found) missingShards.push(key)
    else presentShards.push(found)
  }

  const buildShas = [...new Set(presentShards.map((s) => s.buildSha).filter(Boolean))]
  const testedShas = [...new Set(presentShards.map((s) => s.testedSha).filter(Boolean))]
  const selectionModes = [...new Set(presentShards.map((s) => s.selectionMode).filter(Boolean))]

  const buildMismatch = buildShas.length > 1
  const selectionMismatch = selectionModes.length > 1
  const complete =
    missingShards.length === 0 && !buildMismatch && !selectionMismatch && presentShards.length > 0

  const issues = []
  if (missingShards.length > 0) issues.push(`missing shards: ${missingShards.join(", ")}`)
  if (buildMismatch) issues.push(`mixed buildSha across shards: ${buildShas.join(", ")}`)
  if (selectionMismatch)
    issues.push(`mixed selectionMode across shards: ${selectionModes.join(", ")}`)

  return {
    completeness: presentShards.length === 0 ? "empty" : complete ? "complete" : "partial",
    completenessNote:
      issues.length === 0
        ? `All ${expected.length} shards verified on single build (${buildShas[0] || "unknown"}).`
        : `Partial E2E merge: ${issues.join("; ")}.`,
    expectedShardCount: expected.length,
    presentShardCount: presentShards.length,
    missingShards,
    buildSha: buildShas.length === 1 ? buildShas[0] : "",
    testedSha: testedShas.length === 1 ? testedShas[0] : (presentShards[0]?.testedSha ?? ""),
    selectionMode: selectionModes.length === 1 ? selectionModes[0] : "mixed",
    shards: presentShards.map((s) => ({
      project: s.project,
      shard: Number(s.shard),
      totalShards: Number(s.totalShards ?? shardsPerProject),
      runAttempt: Number(s.runAttempt ?? 1),
      buildSha: s.buildSha ?? "",
      testedSha: s.testedSha ?? "",
      selectionMode: s.selectionMode ?? "",
      conclusion: s.conclusion ?? "unknown",
    })),
  }
}

export function buildE2eManifest({
  shardRecords,
  expectedProjects = ["chromium", "mobile-pixel-7"],
  shardsPerProject = 2,
  runId = null,
  runAttempt = null,
  prNumber = null,
  prHeadSha = "",
  fallbackTestedSha = "",
  conclusion = "unknown",
  repository = "",
}) {
  const evaluation = evaluateE2eShards({ shardRecords, expectedProjects, shardsPerProject })
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    source: "product-e2e",
    repository,
    runId: runId ? Number(runId) : null,
    runAttempt: runAttempt ? Number(runAttempt) : null,
    prNumber: prNumber ? Number(prNumber) : null,
    prHeadSha: String(prHeadSha ?? ""),
    testedSha: evaluation.testedSha || String(fallbackTestedSha ?? ""),
    buildSha: evaluation.buildSha,
    selectionMode: evaluation.selectionMode,
    conclusion: String(conclusion || "unknown"),
    completeness: evaluation.completeness,
    completenessNote: evaluation.completenessNote,
    expectedShardCount: evaluation.expectedShardCount,
    presentShardCount: evaluation.presentShardCount,
    missingShards: evaluation.missingShards,
    shards: evaluation.shards,
    generatedAt: new Date().toISOString(),
  }
}

export function buildStorybookManifest({
  testedSha = "",
  prHeadSha = "",
  prNumber = null,
  runId = null,
  runAttempt = null,
  conclusion = "unknown",
  repository = "",
  selectionMode = "quality",
  storySelectionCount = 0,
}) {
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    source: "storybook",
    repository,
    runId: runId ? Number(runId) : null,
    runAttempt: runAttempt ? Number(runAttempt) : null,
    prNumber: prNumber ? Number(prNumber) : null,
    prHeadSha: String(prHeadSha ?? ""),
    testedSha: String(testedSha ?? ""),
    buildSha: String(testedSha ?? ""),
    selectionMode,
    storySelectionCount: Number(storySelectionCount ?? 0),
    conclusion: String(conclusion || "unknown"),
    completeness: "complete",
    completenessNote: `Storybook ${selectionMode} run (${storySelectionCount} selected story files).`,
    generatedAt: new Date().toISOString(),
  }
}

function readJsonFilesRecursive(dir) {
  if (!existsSync(dir)) return []
  const records = []
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.isFile() && entry.name.endsWith(".json")) {
        try {
          records.push(JSON.parse(readFileSync(full, "utf8")))
        } catch {
          // Ignore malformed shard metadata; completeness check flags missing shard
        }
      }
    }
  }
  return records
}

function writeJson(outFile, payload) {
  mkdirSync(path.dirname(outFile), { recursive: true })
  writeFileSync(outFile, `${JSON.stringify(payload, null, 2)}\n`, "utf8")
}

export function createManifestCli() {
  const program = new Command()
    .name("playground-manifest")
    .description("Emit and verify compact CI manifests for Journey Playground.")
    .exitOverride()

  program
    .command("build-stamp")
    .requiredOption("--out <file>", "Output stamp JSON path.")
    .requiredOption("--tested-sha <sha>", "Checked-out git HEAD SHA.")
    .option("--pr-head-sha <sha>", "PR head SHA.", "")
    .option("--run-id <id>", "Workflow run ID.")
    .option("--run-attempt <n>", "Workflow run attempt.")
    .action((opts) => {
      writeJson(opts.out, {
        schemaVersion: MANIFEST_SCHEMA_VERSION,
        kind: "e2e-build-stamp",
        buildSha: opts.testedSha,
        testedSha: opts.testedSha,
        prHeadSha: opts.prHeadSha || opts.testedSha,
        runId: opts.runId ? Number(opts.runId) : null,
        runAttempt: opts.runAttempt ? Number(opts.runAttempt) : null,
        generatedAt: new Date().toISOString(),
      })
    })

  program
    .command("shard-meta")
    .requiredOption("--out <file>", "Output shard metadata JSON path.")
    .requiredOption("--project <name>", "Playwright project.")
    .requiredOption("--shard <n>", "1-based shard index.")
    .option("--total-shards <n>", "Total shards per project.", "2")
    .option("--build-stamp <file>", "Path to .playground-build-stamp.json.")
    .option("--tested-sha <sha>", "Checked-out git HEAD SHA.", "")
    .option("--pr-head-sha <sha>", "PR head SHA.", "")
    .option("--selection-mode <mode>", "Selection mode (pr-gate | full).", "pr-gate")
    .option("--run-id <id>", "Workflow run ID.")
    .option("--run-attempt <n>", "Workflow run attempt.", "1")
    .option("--conclusion <status>", "Step/job outcome.", "unknown")
    .action((opts) => {
      let buildSha = opts.testedSha
      if (opts.buildStamp && existsSync(opts.buildStamp)) {
        try {
          const stamp = JSON.parse(readFileSync(opts.buildStamp, "utf8"))
          if (stamp?.buildSha) buildSha = String(stamp.buildSha)
        } catch {
          // Fall back to testedSha
        }
      }
      writeJson(opts.out, {
        schemaVersion: MANIFEST_SCHEMA_VERSION,
        kind: "e2e-shard-meta",
        project: opts.project,
        shard: Number(opts.shard),
        totalShards: Number(opts.totalShards),
        buildSha,
        testedSha: opts.testedSha || buildSha,
        prHeadSha: opts.prHeadSha || "",
        selectionMode: opts.selectionMode,
        runId: opts.runId ? Number(opts.runId) : null,
        runAttempt: Number(opts.runAttempt),
        conclusion: opts.conclusion,
        generatedAt: new Date().toISOString(),
      })
    })

  program
    .command("e2e-manifest")
    .requiredOption("--shard-dir <dir>", "Directory containing downloaded e2e-shard-meta-* files.")
    .requiredOption("--out <file>", "Output manifest JSON path.")
    .option("--projects <csv>", "Expected Playwright projects.", "chromium,mobile-pixel-7")
    .option("--shards-per-project <n>", "Expected shards per project.", "2")
    .option("--run-id <id>", "Workflow run ID.")
    .option("--run-attempt <n>", "Workflow run attempt.", "1")
    .option("--pr-number <n>", "Pull request number.")
    .option("--pr-head-sha <sha>", "PR head SHA.", "")
    .option("--tested-sha <sha>", "Fallback git HEAD SHA.", "")
    .option("--conclusion <status>", "Upstream e2e job conclusion.", "unknown")
    .option("--repository <slug>", "owner/repo.", "")
    .action((opts) => {
      const records = readJsonFilesRecursive(opts.shardDir).filter(
        (r) => r && r.kind === "e2e-shard-meta"
      )
      const expectedProjects = opts.projects
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean)
      const manifest = buildE2eManifest({
        shardRecords: records,
        expectedProjects,
        shardsPerProject: Number(opts.shardsPerProject),
        runId: opts.runId,
        runAttempt: opts.runAttempt,
        prNumber: opts.prNumber,
        prHeadSha: opts.prHeadSha,
        fallbackTestedSha: opts.testedSha,
        conclusion: opts.conclusion,
        repository: opts.repository,
      })
      writeJson(opts.out, manifest)
    })

  program
    .command("storybook-meta")
    .requiredOption("--out <file>", "Output manifest JSON path.")
    .requiredOption("--tested-sha <sha>", "Checked-out git HEAD SHA.")
    .option("--pr-head-sha <sha>", "PR head SHA.", "")
    .option("--pr-number <n>", "Pull request number.")
    .option("--run-id <id>", "Workflow run ID.")
    .option("--run-attempt <n>", "Workflow run attempt.", "1")
    .option("--conclusion <status>", "Storybook quality outcome.", "unknown")
    .option("--repository <slug>", "owner/repo.", "")
    .option("--selection-file <file>", "Path to .storybook/quality-stories.json.")
    .action((opts) => {
      let count = 0
      if (opts.selectionFile && existsSync(opts.selectionFile)) {
        try {
          const list = JSON.parse(readFileSync(opts.selectionFile, "utf8"))
          if (Array.isArray(list)) count = list.length
        } catch {
          // Leave 0
        }
      }
      const manifest = buildStorybookManifest({
        testedSha: opts.testedSha,
        prHeadSha: opts.prHeadSha,
        prNumber: opts.prNumber,
        runId: opts.runId,
        runAttempt: opts.runAttempt,
        conclusion: opts.conclusion,
        repository: opts.repository,
        storySelectionCount: count,
      })
      writeJson(opts.out, manifest)
    })

  return program
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createManifestCli().parse(process.argv)
}
