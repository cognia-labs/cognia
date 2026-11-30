import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { test } from "node:test"

import { forwardedJestArgs, routedJestArgs } from "./jest.mjs"

test("lanes preserve forwarded flags and keep their project selector separate from paths", () => {
  for (const [lane, projects] of Object.entries({
    unit: ["node", "jsdom"],
    heavy: ["heavy", "build", "pty"],
    build: ["build"],
    pty: ["pty"],
  })) {
    const args = forwardedJestArgs([`--lane=${lane}`, "--", "--listTests", "--json"])
    assert.deepEqual(args.slice(0, projects.length + 1), ["--selectProjects", ...projects])
    assert.equal(args[projects.length + 1], "--config")
    assert.deepEqual(args.slice(-2), ["--listTests", "--json"])
    assert.equal(args.includes("--"), false)
    assert.equal(args.includes("--maxWorkers=1"), lane !== "unit")
  }
  assert.throws(() => forwardedJestArgs(["--lane=unknown"]), /Unknown Jest lane/)
  assert.throws(() => forwardedJestArgs(["--lane=constructor"]), /Unknown Jest lane/)
  for (const args of [["--runInBand"], ["-i"], ["--maxWorkers=2"], ["-w", "2"]]) {
    assert.equal(
      forwardedJestArgs(["--lane=heavy", "--", ...args]).includes("--maxWorkers=1"),
      false
    )
  }
})

test("drops the separator pnpm leaves in front of forwarded arguments", () => {
  assert.deepEqual(forwardedJestArgs(["--", "lib/a.test.ts", "-t", "name", "--maxWorkers=1"]), [
    "lib/a.test.ts",
    "-t",
    "name",
    "--maxWorkers=1",
  ])
})

test("leaves arguments without a leading separator alone", () => {
  assert.deepEqual(forwardedJestArgs(["lib/a.test.ts", "--runInBand"]), [
    "lib/a.test.ts",
    "--runInBand",
  ])
  assert.deepEqual(forwardedJestArgs([]), [])
})

test("keeps a separator the caller wrote after other arguments", () => {
  assert.deepEqual(forwardedJestArgs(["--runInBand", "--", "x"]), ["--runInBand", "--", "x"])
})

// End to end through the real Jest binary: a flag after `--` must act as a
// flag. `--version` prints and exits without building the config or the Haste
// map, so this stays cheap; before the fix Jest took it as a path pattern and
// went looking for test files instead.
test("a flag forwarded after `--` reaches Jest as a flag", () => {
  const result = spawnSync(process.execPath, ["scripts/test/jest.mjs", "--", "--version"], {
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+/)
})

const ownersByFile = {
  "lib/a.test.ts": ["node"],
  "components/b.test.tsx": ["jsdom"],
  "cli/src/tui/pty/node-pty-harness.test.ts": ["pty"],
  "lib/source.ts": [],
}
const routingDeps = {
  isFile: (file) => Object.hasOwn(ownersByFile, file),
  projectsFor: (file) => ownersByFile[file],
  configPath: "/repo/jest.config.ts",
}

test("a run that names its test files selects only the projects that own them", () => {
  assert.deepEqual(routedJestArgs(["lib/a.test.ts", "--runInBand"], routingDeps), [
    "--selectProjects",
    "node",
    "--config",
    "/repo/jest.config.ts",
    "lib/a.test.ts",
    "--runInBand",
  ])
  assert.deepEqual(
    routedJestArgs(
      ["lib/a.test.ts", "-t", "a name", "components/b.test.tsx", "--maxWorkers", "2"],
      routingDeps
    ).slice(0, 5),
    ["--selectProjects", "node", "jsdom", "--config", "/repo/jest.config.ts"]
  )
  assert.deepEqual(
    routedJestArgs(
      ["--testNamePattern=x", "cli/src/tui/pty/node-pty-harness.test.ts"],
      routingDeps
    ).slice(0, 2),
    ["--selectProjects", "pty"]
  )
})

test("anything that is not a known test file keeps every project", () => {
  for (const args of [
    [],
    ["--runInBand"],
    ["lib"],
    ["lib/a.test.ts", "lib/missing.test.ts"],
    ["lib/source.ts"],
    ["lib/a.test.ts", "--changedSince=origin/dev"],
    ["--findRelatedTests", "lib/a.test.ts"],
    ["--selectProjects", "jsdom", "lib/a.test.ts"],
    ["-c", "other.config.ts", "lib/a.test.ts"],
    ["--watch", "lib/a.test.ts"],
    ["--runInBand", "--", "lib/a.test.ts"],
  ]) {
    assert.deepEqual(routedJestArgs(args, routingDeps), args, JSON.stringify(args))
  }
})

// Through the real Jest binary: the routed arguments must still find the file
// (`--config` closes the variadic project list, the path stays a path).
test("a routed one-file run still lists that file", () => {
  const routed = spawnSync(
    process.execPath,
    ["scripts/test/jest.mjs", "--", "lib/utils/hash.test.ts", "--listTests"],
    { encoding: "utf8" }
  )
  assert.equal(routed.status, 0, routed.stderr)
  const lines = routed.stdout.split("\n").map((line) => line.trim())
  assert.ok(lines.includes("Running one project: node"), routed.stdout)
  assert.deepEqual(
    lines.filter((line) => path.isAbsolute(line)).map((line) => line.replaceAll("\\", "/")),
    [`${process.cwd().replaceAll("\\", "/")}/lib/utils/hash.test.ts`]
  )
})
