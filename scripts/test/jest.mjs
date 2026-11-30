#!/usr/bin/env node
/**
 * The `pnpm test*` entry point: Jest, minus one argument.
 *
 * pnpm forwards `pnpm test -- <args>` with the `--` still in front, and Jest
 * reads every argument after a bare `--` as a test path pattern. So the
 * documented `pnpm test -- path/to/file.test.ts` only worked for paths: any
 * flag after it was silently turned into a pattern too. `pnpm test -- a.test.ts
 * -t name --maxWorkers=1` filtered by no name and capped no workers. `-t` alone
 * matches every path containing "-t", which is over a thousand suites, and they
 * ran on the full default worker pool (75% of cores, about 2 GB each). That
 * was enough to stall a 48 GB machine. `pnpm test -- --listTests` searched for
 * a file named `--listTests`.
 *
 * Dropping that one leading separator makes the forwarded arguments mean what
 * they say. Only a LEADING `--` is dropped: one later in the list was written
 * by the caller on purpose.
 */

import { spawn } from "node:child_process"
import { statSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { jestProjectsForTestFile } from "./jest-projects.mjs"

const JEST_CONFIG = fileURLToPath(new URL("../../jest.config.ts", import.meta.url))
const ROOT_DIR = fileURLToPath(new URL("../../", import.meta.url))

/** The arguments to hand Jest, given what pnpm passed this script. */
export function forwardedJestArgs(argv) {
  if (argv[0]?.startsWith("--lane=")) {
    const lane = argv[0].slice("--lane=".length)
    const lanes = {
      unit: ["node", "jsdom"],
      heavy: ["heavy", "build", "pty"],
      build: ["build"],
      pty: ["pty"],
    }
    const projects = Object.hasOwn(lanes, lane) ? lanes[lane] : undefined
    if (!projects) throw new Error(`Unknown Jest lane: ${lane}`)
    const rest = argv.slice(1)
    const forwarded = rest[0] === "--" ? rest.slice(1) : rest
    const explicitWorkers = forwarded.some((arg) =>
      /^(?:--runInBand(?:=|$)|-i$|--maxWorkers(?:=|$)|-w(?:=|\d|$))/.test(arg)
    )
    return [
      "--selectProjects",
      ...projects,
      "--config",
      JEST_CONFIG,
      ...(lane === "unit" || explicitWorkers ? [] : ["--maxWorkers=1"]),
      ...forwarded,
    ]
  }
  return argv[0] === "--" ? argv.slice(1) : argv
}

/**
 * Flags that choose the test files or the projects themselves. With any of
 * them the run is left to select as it always did.
 */
const SELECTION_FLAGS = new Set([
  "--selectProjects",
  "--ignoreProjects",
  "--projects",
  "--config",
  "-c",
  "--rootDir",
  "--roots",
  "--findRelatedTests",
  "--related",
  "--changedSince",
  "-o",
  "--onlyChanged",
  "--lastCommit",
  "-f",
  "--onlyFailures",
  "--watch",
  "--watchAll",
  "--testPathPatterns",
  "--testPathIgnorePatterns",
  "--testMatch",
  "--testRegex",
  "--showConfig",
  "--clearCache",
  "--init",
  "--version",
  "-v",
  "--help",
  "-h",
])

/** Flags whose value is the next argument, so it is not read as a path. */
const VALUE_FLAGS = new Set([
  "-t",
  "--testNamePattern",
  "-w",
  "--maxWorkers",
  "--maxConcurrency",
  "--testTimeout",
  "--seed",
  "--shard",
  "--outputFile",
  "--coverageDirectory",
  "--coverageProvider",
  "--testEnvironment",
  "--testSequencer",
  "--testFailureExitCode",
  "--cacheDirectory",
  "--globalSetup",
  "--globalTeardown",
])

/**
 * Selects only the projects that own the test files a run names.
 *
 * Every Jest project crawls the repository into its own Haste map before it
 * runs anything, and there are five, so a one-file run spent most of its time
 * on four maps it never used. When every positional argument is an existing
 * test file, the run gets `--selectProjects` with the projects that collect
 * them (`jest-projects.mjs`). Anything else (a directory, a pattern, a value
 * this parser does not know, a flag that selects on its own) keeps the old
 * behaviour, so a guess can only cost speed, never a test. `--config` closes
 * the variadic `--selectProjects` list, as in the lanes above.
 */
export function routedJestArgs(args, deps = {}) {
  const isFile =
    deps.isFile ??
    ((file) => {
      try {
        return statSync(file).isFile()
      } catch {
        return false
      }
    })
  const projectsFor =
    deps.projectsFor ?? ((file) => jestProjectsForTestFile(path.resolve(file), ROOT_DIR))
  const files = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--") return args
    if (arg.startsWith("-")) {
      const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg
      if (SELECTION_FLAGS.has(name)) return args
      if (!arg.includes("=") && VALUE_FLAGS.has(name)) index++
      continue
    }
    files.push(arg)
  }
  if (files.length === 0) return args
  const projects = new Set()
  for (const file of files) {
    if (!isFile(file)) return args
    const owners = projectsFor(file)
    if (owners.length === 0) return args
    for (const owner of owners) projects.add(owner)
  }
  return ["--selectProjects", ...projects, "--config", deps.configPath ?? JEST_CONFIG, ...args]
}

async function main() {
  // The feature module registries are gitignored and generated (ADR-0250 §14);
  // suites import them, so a run regenerates them first.
  const { ensureModuleRegistries } = await import("../build/gen-module-registry.mjs")
  ensureModuleRegistries()
  const jestBin = createRequire(import.meta.url).resolve("jest/bin/jest")
  const argv = process.argv.slice(2)
  const forwarded = forwardedJestArgs(argv)
  const jestArgs = argv[0]?.startsWith("--lane=") ? forwarded : routedJestArgs(forwarded)
  const child = spawn(process.execPath, [...process.execArgv, jestBin, ...jestArgs], {
    stdio: "inherit",
  })
  // Ctrl-C reaches the whole foreground group already; forwarding covers a
  // parent that signals only this process, so no Jest run outlives it.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => child.kill(signal))
  }
  child.on("exit", (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal)
      process.kill(process.pid, signal)
      return
    }
    process.exit(code ?? 1)
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(error.message)
    process.exit(1)
  })
