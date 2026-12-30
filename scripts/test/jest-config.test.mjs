import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"

import buildConfig from "../../jest.config.ts"
import { JEST_PROJECT_NAMES, jestProjectsForTestFile } from "./jest-projects.mjs"
import testingLibrary from "./jest-testing-library.cjs"

const config = await buildConfig()
const root = process.cwd().replaceAll("\\", "/")
const require = createRequire(import.meta.url)
const { default: HasteMap } = createRequire(require.resolve("@jest/test-sequencer"))(
  "jest-haste-map"
)

function discoveryFixture(t) {
  const rootDir = mkdtempSync(path.join(tmpdir(), "jest-discovery-"))
  t.after(() => rmSync(rootDir, { recursive: true, force: true }))
  const create = (project, overrides) =>
    HasteMap.create({
      ...project.haste,
      id: project.displayName,
      rootDir,
      roots: [rootDir],
      cacheDirectory: rootDir,
      extensions: ["js"],
      platforms: [],
      maxWorkers: 1,
      useWatchman: false,
      ...overrides,
    })
  return { rootDir, create }
}

test("only concurrent projects with identical discovery inputs share a file index", async (t) => {
  const { rootDir, create } = discoveryFixture(t)
  const file = path.join(rootDir, "example.js")
  writeFileSync(file, "module.exports = 1")
  const maps = await Promise.all([
    ...config.projects.map((project) => create(project)),
    create(config.projects[0], { ignorePattern: /example\.js$/ }),
  ])
  const results = await Promise.all(maps.map((map) => map.build()))
  const different = results.pop()
  assert.equal(results[0].hasteFS.exists(file), true)
  assert.equal(different.hasteFS.exists(file), false)
  assert.equal(new Set(results.map(({ hasteFS }) => hasteFS)).size, 1)

  const added = path.join(rootDir, "new.js")
  rmSync(file)
  writeFileSync(added, "module.exports = 2")
  const next = await create(config.projects[0])
  const { hasteFS } = await next.build()
  assert.equal(hasteFS.exists(added), true)
  assert.equal(hasteFS.exists(file), false)
})

test("a failed scan rejects all callers and allows the next scan to retry", async (t) => {
  const { create } = discoveryFixture(t)
  const failure = new Error("crawl failed")
  const build = t.mock.method(HasteMap.prototype, "build", async () => {
    throw failure
  })
  const maps = await Promise.all(config.projects.map((project) => create(project)))
  await Promise.all(maps.map((map) => assert.rejects(map.build(), failure)))
  assert.equal(build.mock.callCount(), 1)
  build.mock.restore()
  const next = await create(config.projects[0])
  assert.ok((await next.build()).hasteFS)
})

test("watch projects keep independent indexes and listeners", async (t) => {
  const { create } = discoveryFixture(t)
  // Keep real event emitters without starting persistent filesystem watchers.
  t.mock.method(HasteMap.prototype, "build", async function () {
    return this
  })
  const watches = await Promise.all(
    config.projects.map((project) => create(project, { watch: true }))
  )
  const emitters = await Promise.all(watches.map((map) => map.build()))
  assert.equal(new Set(emitters).size, watches.length)
  const listener = t.mock.fn()
  watches[0].on("change", listener)
  for (const emitter of emitters) emitter.emit("change")
  assert.equal(listener.mock.callCount(), 1)
})

test("all projects reuse one Next.js transform and keep the shared ignore rules", () => {
  // next/jest creates a fresh transform on each resolution. Count those
  // objects instead of imposing a wall-clock budget on shared CI runners.
  const transforms = new Set(config.projects.map((project) => project.transform))
  assert.equal(transforms.size, 1)
  const shared = config.projects.find((project) => project.displayName === "build")
  assert.ok(Object.keys(shared.transform).length > 0)
  assert.ok(shared.testPathIgnorePatterns.includes("/.next/"))
  for (const project of config.projects) {
    assert.deepEqual(
      project.testPathIgnorePatterns.slice(0, shared.testPathIgnorePatterns.length),
      shared.testPathIgnorePatterns,
      project.displayName
    )
  }
})

test("Testing Library cache separates entry points, source and Jest modes", () => {
  const options = { config: { rootDir: process.cwd() }, configString: "jsdom", instrument: false }
  const key = testingLibrary.getCacheKey("source", "dom.js", options)
  assert.equal(testingLibrary.getCacheKey("source", "dom.js", options), key)
  assert.notEqual(testingLibrary.getCacheKey("changed", "dom.js", options), key)
  assert.notEqual(testingLibrary.getCacheKey("source", "jest-dom.js", options), key)
  assert.notEqual(
    testingLibrary.getCacheKey("source", "dom.js", { ...options, configString: "node" }),
    key
  )
  assert.notEqual(
    testingLibrary.getCacheKey("source", "dom.js", { ...options, instrument: true }),
    key
  )
})

test("Jest transforms the Testing Library entry points and AI SDK at pnpm boundaries", () => {
  const child = spawnSync(process.execPath, ["node_modules/jest/bin/jest.js", "--showConfig"], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 30000,
  })
  assert.equal(child.status, 0, child.stderr)
  const resolved = JSON.parse(child.stdout.slice(child.stdout.indexOf("{")))
  for (const project of resolved.configs) {
    const ignored = (file) =>
      project.transformIgnorePatterns.some((pattern) => new RegExp(pattern).test(file))
    for (const name of ["dom", "jest-dom", "user-event"]) {
      const file = require.resolve(`@testing-library/${name}`)
      assert.equal(ignored(file), false, file)
      const match = project.transform.find(([pattern]) => new RegExp(pattern).test(file))
      assert.equal(match?.[1], path.resolve("scripts/test/jest-testing-library.cjs"))
    }
    assert.equal(ignored(require.resolve("@testing-library/react")), true)
    assert.equal(ignored(require.resolve("react")), true)
    assert.equal(
      ignored(
        path.join(
          process.cwd(),
          "node_modules",
          ".pnpm",
          "ai@7.0.128",
          "node_modules",
          "ai",
          "dist",
          "index.js"
        )
      ),
      false
    )
    assert.equal(ignored(path.join(process.cwd(), "node_modules", "ai", "dist", "index.js")), false)
    assert.equal(
      ignored(
        path.join(
          process.cwd(),
          "node_modules",
          ".pnpm",
          "tailwindcss@4",
          "node_modules",
          "tailwindcss",
          "dist",
          "index.js"
        )
      ),
      true
    )
  }
})

function isHidden(project, file) {
  return project.modulePathIgnorePatterns.some((pattern) =>
    new RegExp(pattern.replaceAll("<rootDir>", root)).test(`${root}/${file}`)
  )
}

test("all Jest projects keep temporary and generated native output out of the file index", () => {
  for (const project of config.projects) {
    for (const file of [
      "out-profile/_cognia/builtin-plugins/cognia-office/resources/runtime/package.json",
      "cli/.cache/plugin-extraction-js/_cognia/builtin-plugins/cognia-office/resources/runtime/package.json",
      ".tmp/cli-probe/bundle.js",
      ".tmp/cli-probe/example.test.ts",
      ".codex-tmp/audit/example.test.ts",
      ".next-mobile-dev/dev/server/chunk.js",
      "dist/ios/App/public/chunk.js",
      "mobile/android/app/build/intermediates/metadata.json",
      "mobile/ios/App/App/public/chunk.js",
    ]) {
      assert.equal(isHidden(project, file), true, `${project.displayName}: ${file}`)
    }
    for (const file of [
      "plugins/cognia-office/runtime/package.json",
      "cli/src/plugin-extraction-js.test.ts",
      "lib/connectors/runtime.test.ts",
      "components/mobile/shell.test.tsx",
      "hooks/use-mobile.test.ts",
      "packages/agent/src/index.test.ts",
    ]) {
      assert.equal(isHidden(project, file), false, `${project.displayName}: ${file}`)
    }
  }
})

function readBudget({ cores = 14, freeGb = 48, totalGb = 48, ci = false, coverage = false }) {
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import os from "node:os";
    os.cpus = () => Array(${cores}).fill({});
    os.freemem = () => ${freeGb} * 1e9;
    os.totalmem = () => ${totalGb} * 1e9;
    const { default: buildConfig } = await import("./jest.config.ts");
    const config = await buildConfig();
    console.log(JSON.stringify({ maxWorkers: config.maxWorkers, idleLimit: config.workerIdleMemoryLimit }));
  `,
    ],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: { ...process.env, CI: ci ? "1" : "", JEST_COVERAGE: coverage ? "1" : "" },
      timeout: 30_000,
    }
  )
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout.slice(child.stdout.indexOf("{")))
}

test("local worker budget stays conservative and follows available memory", () => {
  assert.equal(readBudget({}).maxWorkers, 2)
  assert.equal(readBudget({ freeGb: 0.2 }).maxWorkers, 1)
  assert.equal(readBudget({ cores: 1 }).maxWorkers, 1)
})

test("CI and coverage workers respect both CPU and memory budgets", () => {
  assert.equal(readBudget({ cores: 64, totalGb: 128, freeGb: 128, ci: true }).maxWorkers, 4)
  assert.equal(readBudget({ cores: 64, freeGb: 6, ci: true }).maxWorkers, 2)
  assert.equal(readBudget({ cores: 64, freeGb: 0.2, ci: true }).maxWorkers, 1)
  assert.equal(readBudget({ cores: 64, freeGb: 5, ci: true, coverage: true }).maxWorkers, 2)
  assert.equal(readBudget({ freeGb: 0.2, coverage: true }).maxWorkers, 1)
  assert.equal(readBudget({ coverage: true }).idleLimit, "768MB")
})

test("an explicit Jest CLI worker budget overrides the default", () => {
  const child = spawnSync(
    process.execPath,
    ["node_modules/jest/bin/jest.js", "--showConfig", "--maxWorkers=3"],
    { cwd: process.cwd(), encoding: "utf8", timeout: 30_000 }
  )
  assert.equal(child.status, 0, child.stderr)
  assert.equal(JSON.parse(child.stdout.slice(child.stdout.indexOf("{"))).globalConfig.maxWorkers, 3)
})

test("Jest configuration resolves source modules from the repository root", () => {
  for (const project of config.projects) {
    assert.equal(project.moduleNameMapper["^@/(.*)$"], "<rootDir>/$1")
  }
  assert.equal(
    path.resolve(config.testSequencer),
    path.join(process.cwd(), "scripts/test/jest-timing-sequencer.cjs")
  )
})

test("default Jest keeps heavy checks, while unit projects cannot collect them twice", () => {
  assert.deepEqual(
    config.projects.map((project) => project.displayName),
    ["node", "jsdom", "heavy", "build", "pty"]
  )
  for (const project of config.projects.slice(0, 2)) {
    for (const file of [
      "components/chat/markdown-renderer.heavy.test.ts",
      "cli/src/agent/subagent-background-tasks.heavy.test.ts",
    ]) {
      assert.equal(
        project.testPathIgnorePatterns.some((pattern) => new RegExp(pattern).test(file)),
        true
      )
    }
  }
  assert.equal(config.projects[2].testEnvironment, "node")
  assert.equal(config.collectCoverage, false)
})

test("build and real PTY suites stay in default validation but outside unit projects", () => {
  for (const name of ["build", "pty"]) {
    assert.ok(
      config.projects.some((project) => project.displayName === name),
      `${name} is included`
    )
  }
  for (const file of [
    "cli/src/cli/entry.bundle.test.ts",
    "cli/src/cli/coding-loop.bundle.test.ts",
    "cli/src/tui/pty/conversation-driver.test.ts",
    "cli/src/tui/pty/node-pty-harness.test.ts",
    "cli/src/tui/pty/conversation-control.test.ts",
  ]) {
    for (const project of config.projects.slice(0, 2)) {
      assert.equal(
        project.testPathIgnorePatterns.some((pattern) =>
          new RegExp(pattern).test(`${root}/${file}`)
        ),
        true,
        `${project.displayName}: ${file}`
      )
    }
  }
  for (const file of ["terminal-screen.test.ts", "a-new-helper.test.ts"]) {
    const node = config.projects.find((project) => project.displayName === "node")
    assert.equal(
      node.testPathIgnorePatterns.some((pattern) =>
        new RegExp(pattern).test(`${root}/cli/src/tui/pty/${file}`)
      ),
      false,
      `${file} remains a unit test`
    )
  }
})

/** Every test file one project lists, as Jest itself finds them. */
function listTests(project) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "node_modules/jest/bin/jest.js",
        "--listTests",
        "--selectProjects",
        project,
        "--config",
        "jest.config.ts",
      ],
      { cwd: process.cwd() }
    )
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => (stdout += chunk))
    child.stderr.on("data", (chunk) => (stderr += chunk))
    child.on("error", reject)
    child.on("exit", (code) => {
      if (code !== 0) reject(new Error(`jest --listTests ${project} exited ${code}: ${stderr}`))
      // Next and Jest print status lines ("Running one project: …") beside the list.
      else
        resolve(
          stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => path.isAbsolute(line))
        )
    })
  })
}

// `scripts/test/jest.mjs` selects projects by `jestProjectsForTestFile`, the
// regex twin of the projects' globs: if the twin named fewer projects than
// Jest, a one-file run would silently skip that file's suite.
test("test-file routing names exactly the projects Jest collects each file in", async () => {
  const owners = new Map()
  const listed = await Promise.all(JEST_PROJECT_NAMES.map((name) => listTests(name)))
  JEST_PROJECT_NAMES.forEach((name, index) => {
    assert.ok(listed[index].length > 0 || name === "pty", `${name} lists tests`)
    for (const file of listed[index]) owners.set(file, [...(owners.get(file) ?? []), name])
  })
  assert.ok(owners.size > 1000, `listed ${owners.size} test files`)
  const helper = path.resolve("tests/e2e/helpers/shared-chat.test.ts")
  assert.deepEqual(owners.get(helper), ["node"], "Playwright helper is collected only by node")
  const mismatches = []
  for (const [file, projects] of owners) {
    const routed = jestProjectsForTestFile(file, process.cwd())
    if (routed.join() !== projects.join())
      mismatches.push(`${file}: jest ${projects} routed ${routed}`)
  }
  assert.deepEqual(mismatches, [])
})

test("test-file routing never names a project for files outside the repository or no test", () => {
  assert.deepEqual(jestProjectsForTestFile("lib/utils/hash.ts", process.cwd()), [])
  assert.deepEqual(jestProjectsForTestFile("/elsewhere/lib/a.test.ts", process.cwd()), [])
  assert.deepEqual(jestProjectsForTestFile("lib/a.test.tsx", process.cwd()), ["jsdom"])
  assert.deepEqual(jestProjectsForTestFile("lib/a.test.ts", process.cwd()), ["node"])
  assert.deepEqual(jestProjectsForTestFile("lib/a.heavy.test.ts", process.cwd()), ["heavy"])
})
