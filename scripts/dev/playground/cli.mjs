#!/usr/bin/env node
/**
 * Cognia Journey Playground CLI.
 *
 * Read-only journey workbench + targeted local Playwright execution + PR
 * evidence pull via authenticated `gh` + native Trace/HTML report launch.
 *
 * Usage:
 *   pnpm playground open [--port 4173] [--no-serve]
 *   pnpm playground run <scene> [--static] [--project <name>] [--port 3000]
 *   pnpm playground debug <scene> [--static] [--project <name>] [--port 3000]
 *   pnpm playground pull --pr <num> [--sha <sha>] [--with-reports]
 *   pnpm playground trace <executionKey> <caseId> [--retry <n>] [--project <name>]
 *   pnpm playground import --source <product-e2e|storybook|jest> --report <path> [--metadata <path>]
 *   pnpm playground check [--strict-cache]
 */

import path from "node:path"
import { fileURLToPath } from "node:url"
import { Command, CommanderError } from "commander"
import { DEFAULT_CACHE_DIR, DEFAULT_CATALOG_PATH, rebuildIndex } from "./adapters.mjs"
import { auditE2eSystem, formatCoverageReport } from "./coverage.mjs"
import { importReport, openTrace, pullPrEvidence } from "./github.mjs"
import { checkCatalog, debugScene, runScene } from "./runner.mjs"
import { startPlaygroundServer } from "./server.mjs"

function formatStatsLine(stats) {
  return (
    `[playground] index built in ${stats.durationMs}ms ` +
    `(${stats.indexBytes} bytes, artifacts=${stats.parsedArtifacts}, ` +
    `hits=${stats.mappedHits}, misses=${stats.mappedMisses}, ` +
    `untriggered=${stats.untriggeredSources}, partial=${stats.partialExecutions})`
  )
}

function parsePort(value, fallback) {
  const num = Number(value ?? fallback)
  if (!Number.isInteger(num) || num < 0 || num > 65_535) {
    throw new Error(`Invalid port "${value}". Expected integer between 0 and 65535.`)
  }
  return num
}

export function createProgram(deps = {}) {
  const repoRoot = deps.repoRoot ?? process.cwd()
  const out = deps.stdout ?? process.stdout
  const errOut = deps.stderr ?? process.stderr
  const catalogPath = deps.catalogPath ?? DEFAULT_CATALOG_PATH
  const defaultCache = deps.cacheDir ?? path.resolve(repoRoot, DEFAULT_CACHE_DIR)

  const program = new Command()
    .name("pnpm playground")
    .description(
      "Cognia Journey Playground — map Storybook states, Playwright E2E, and Jest checks."
    )
    .exitOverride()
    .showHelpAfterError()
    .configureOutput({
      writeOut: (str) => out.write(str),
      writeErr: (str) => errOut.write(str),
    })

  program
    .command("open")
    .description("Rebuild the journey index and start a loopback read-only preview server.")
    .option("--port <port>", "Loopback port (0 selects a free port).", "4173")
    .option("--cache-dir <dir>", "Cache directory for index and executions.", defaultCache)
    .option("--no-serve", "Only regenerate index.json without starting the HTTP server.")
    .action(async (opts) => {
      const cacheDir = path.resolve(repoRoot, opts.cacheDir)
      const { index, indexPath } = rebuildIndex({ repoRoot, cacheDir, catalogPath })
      out.write(`${formatStatsLine(index.stats)}\n`)
      out.write(`[playground] index: ${indexPath}\n`)
      if (!opts.serve) return

      const port = parsePort(opts.port, 4173)
      const server = await startPlaygroundServer({ indexPath, port })
      out.write(`[playground] preview running at ${server.url}\n`)
      out.write(
        `[playground] press Ctrl+C to stop (open raw HTML reports via \`pnpm playground trace\` or \`playwright show-report\`)\n`
      )

      await new Promise((resolve) => {
        const shutdown = async () => {
          await server.close()
          resolve()
        }
        process.once("SIGINT", shutdown)
        process.once("SIGTERM", shutdown)
      })
    })

  program
    .command("run")
    .description(
      "Run one mapped Playwright journey headlessly via exact --test-list and archive results."
    )
    .argument("<scene>", "Journey or target id from journeys.json.")
    .option(
      "--static",
      "Rebuild NEXT_PUBLIC_E2E=1 static export and serve without reusing an existing server.",
      false
    )
    .option("--project <project>", "Explicit Playwright project override (must match catalog).")
    .option("--port <port>", "App server port for this run.", "3000")
    .option("--cache-dir <dir>", "Cache directory for runs and index.", defaultCache)
    .option(
      "--skip-build",
      "Skip `pnpm test:e2e:build` in static mode (for prebuilt test verification).",
      false
    )
    .action(async (scene, opts) => {
      const cacheDir = path.resolve(repoRoot, opts.cacheDir)
      const port = parsePort(opts.port, 3000)
      const res = await (deps.runScene ?? runScene)({
        repoRoot,
        cacheDir,
        catalogPath,
        sceneId: scene,
        mode: opts.static ? "static" : "dev",
        project: opts.project ?? null,
        port,
        skipBuild: Boolean(opts.skipBuild),
      })
      out.write(
        `[playground] run finished (${res.mode}): key=${res.executionKey} conclusion=${res.conclusion} exitCode=${res.exitCode}\n`
      )
      out.write(`[playground] artifacts: ${res.runDir}\n`)
      if (res.exitCode !== 0) process.exitCode = res.exitCode
    })

  program
    .command("debug")
    .description(
      "Open Playwright interactive UI Mode (--ui) for one mapped journey (does not archive a run)."
    )
    .argument("<scene>", "Journey or target id from journeys.json.")
    .option("--static", "Rebuild NEXT_PUBLIC_E2E=1 static export and disable server reuse.", false)
    .option("--project <project>", "Explicit Playwright project override (must match catalog).")
    .option("--port <port>", "App server port for UI Mode.", "3000")
    .option("--cache-dir <dir>", "Cache directory for lockfile.", defaultCache)
    .option("--skip-build", "Skip `pnpm test:e2e:build` in static mode.", false)
    .action(async (scene, opts) => {
      const cacheDir = path.resolve(repoRoot, opts.cacheDir)
      const port = parsePort(opts.port, 3000)
      out.write(
        `[playground] launching Playwright UI Mode (--ui) using spec + project + grep (interactive session; not archived as a single execution)\n`
      )
      const res = await (deps.debugScene ?? debugScene)({
        repoRoot,
        cacheDir,
        catalogPath,
        sceneId: scene,
        mode: opts.static ? "static" : "dev",
        project: opts.project ?? null,
        port,
        skipBuild: Boolean(opts.skipBuild),
      })
      if (res.exitCode !== 0) process.exitCode = res.exitCode
    })

  program
    .command("pull")
    .description(
      "Pull CI/CD Pipeline and Storybook evidence for a PR via local authenticated `gh`."
    )
    .requiredOption("--pr <number>", "GitHub pull request number.")
    .option("--sha <sha>", "Optional specific commit SHA (defaults to PR head SHA).")
    .option(
      "--with-reports",
      "Also download full playwright-report HTML archive immediately.",
      false
    )
    .option("--repo <owner/repo>", "Override GitHub repository slug.")
    .option("--cache-dir <dir>", "Cache directory for pulled artifacts and index.", defaultCache)
    .action(async (opts) => {
      const cacheDir = path.resolve(repoRoot, opts.cacheDir)
      const res = await (deps.pullPrEvidence ?? pullPrEvidence)({
        repoRoot,
        cacheDir,
        catalogPath,
        pr: Number(opts.pr),
        sha: opts.sha ?? null,
        withReports: Boolean(opts.withReports),
        repository: opts.repo ?? null,
      })
      out.write(
        `[playground] pulled PR #${res.prNumber} (${res.repository}@${res.prHeadSha.slice(0, 12)}): ${res.executions.join(", ")}\n`
      )
      out.write(`${formatStatsLine(res.stats)}\n`)
    })

  program
    .command("trace")
    .description("Open native Playwright Trace Viewer or HTML Report for a recorded case attempt.")
    .argument("<executionKey>", "Execution key from index.json / playground UI.")
    .argument("<caseId>", "Target id or journey id.")
    .option("--retry <n>", "Retry index (defaults to the first failing attempt).")
    .option("--project <name>", "Project filter when multiple projects ran.")
    .option("--cache-dir <dir>", "Cache directory for artifacts and index.", defaultCache)
    .option("--dry-run", "Resolve and print the native viewer command without launching it.", false)
    .action(async (executionKey, caseId, opts) => {
      const cacheDir = path.resolve(repoRoot, opts.cacheDir)
      const res = await (deps.openTrace ?? openTrace)({
        repoRoot,
        cacheDir,
        catalogPath,
        executionKey,
        caseId,
        retry: opts.retry !== undefined ? Number(opts.retry) : null,
        project: opts.project ?? null,
        dryRun: Boolean(opts.dryRun),
      })
      out.write(`[playground] viewer: ${res.command}\n`)
      out.write(`[playground] locate: ${res.lookupHint}\n`)
    })

  program
    .command("import")
    .description(
      "Offline/fallback import of a user-downloaded Playwright JSON or Jest JUnit report."
    )
    .requiredOption("--source <source>", "Source kind: product-e2e, storybook, or jest.")
    .requiredOption("--report <path>", "Path to report file (or directory of JUnit XML shards).")
    .option("--metadata <path>", "Optional JSON metadata file with testedSha / runId / prNumber.")
    .option("--cache-dir <dir>", "Cache directory for index and snapshots.", defaultCache)
    .action((opts) => {
      const cacheDir = path.resolve(repoRoot, opts.cacheDir)
      const res = (deps.importReport ?? importReport)({
        repoRoot,
        cacheDir,
        catalogPath,
        source: opts.source,
        reportPath: opts.report,
        metadataPath: opts.metadata ?? null,
      })
      out.write(
        `[playground] imported ${res.executionKey} (revisionVerified=${res.revisionVerified}, hits=${res.hits}, misses=${res.misses})\n`
      )
      out.write(`${formatStatsLine(res.stats)}\n`)
    })

  program
    .command("check")
    .description("Validate journeys.json, Storybook index, Playwright discovery, and Jest files.")
    .option("--strict-cache", "Fail when local Storybook index.json has not been built yet.", false)
    .action(async (opts) => {
      const res = await (deps.checkCatalog ?? checkCatalog)({
        repoRoot,
        catalogPath,
        strictCache: Boolean(opts.strictCache),
      })
      for (const check of res.checks) {
        out.write(
          `[playground:check] ${check.status.toUpperCase()} ${check.kind}${check.id ? ` (${check.id})` : ""}: ${check.detail}\n`
        )
      }
      for (const warn of res.warnings) {
        out.write(`[playground:warn] ${warn}\n`)
      }
      for (const err of res.errors) {
        errOut.write(`[playground:error] ${err}\n`)
      }
      if (!res.ok) process.exitCode = 1
    })

  program
    .command("coverage")
    .description(
      "Audit repo-wide E2E specs, Storybook quality selection, governance debt, and Playground journey coverage."
    )
    .option("--json", "Emit machine-readable JSON instead of text summary.", false)
    .action((opts) => {
      const report = auditE2eSystem({ repoRoot, catalogPath })
      if (opts.json) {
        out.write(`${JSON.stringify(report, null, 2)}\n`)
      } else {
        out.write(formatCoverageReport(report))
      }
    })

  return program
}

export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const program = createProgram(deps)
  try {
    await program.parseAsync(argv, { from: "user" })
    return process.exitCode ?? 0
  } catch (error) {
    if (error instanceof CommanderError && error.code === "commander.helpDisplayed") {
      return 0
    }
    const errOut = deps.stderr ?? process.stderr
    errOut.write(`[playground] ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
    return 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli()
}
