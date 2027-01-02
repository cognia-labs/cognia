import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { loadCatalog } from "./adapters.mjs"
import {
  buildTestListEntry,
  checkCatalog,
  debugScene,
  isPortListening,
  resolveJourneyTarget,
  runScene,
  withStaticExportLock,
} from "./runner.mjs"

function makeListJson() {
  return JSON.stringify({
    suites: [
      {
        title: "web/standalone-chat.spec.ts",
        file: "web/standalone-chat.spec.ts",
        suites: [
          {
            title: "web — standalone chat",
            specs: [
              {
                title: "@smoke @critical sends, streams, and restores a browser-native turn",
                file: "web/standalone-chat.spec.ts",
                tests: [{ projectName: "chromium", results: [] }],
              },
            ],
          },
        ],
      },
    ],
  })
}

test("resolveJourneyTarget rejects unknown scenes and mismatched projects", () => {
  const catalog = loadCatalog()
  const resolved = resolveJourneyTarget(catalog, "web-chat.send-and-restore")
  assert.equal(resolved.target.project, "chromium")
  assert.throws(() => resolveJourneyTarget(catalog, "unknown-scene"), /Unknown playground scene/)
  assert.throws(
    () => resolveJourneyTarget(catalog, "web-chat.send-and-restore", "firefox"),
    /mapped to project "chromium"/
  )
})

test("the static export stays exclusive until release and recovers after process exit", async () => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "cognia-pg-lock-"))
  try {
    await withStaticExportLock(repoRoot, async () => {
      await assert.rejects(withStaticExportLock(repoRoot, assert.fail), /Static build\/run lock/)
    })
    const runner = new URL("./runner.mjs", import.meta.url).href
    const crash = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `import { withStaticExportLock } from ${JSON.stringify(runner)}
         await withStaticExportLock(process.argv[1], () => process.exit(23))`,
        repoRoot,
      ],
      { encoding: "utf8", timeout: 10_000, windowsHide: true }
    )
    assert.equal(crash.status, 23, crash.stderr)
    assert.equal(await withStaticExportLock(repoRoot, () => "recovered"), "recovered")
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test("static scenes share the export lock across archive directories and ports", async () => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "cognia-pg-export-"))
  const shared = {
    repoRoot,
    sceneId: "web-chat.send-and-restore",
    mode: "static",
    skipBuild: true,
    exec: async (_cmd, args) => {
      assert.ok(args.includes("--list"), "a contending scene must not launch Playwright")
      return { exitCode: 0, stdout: makeListJson() }
    },
  }
  try {
    await assert.rejects(
      debugScene({
        ...shared,
        port: 3317,
        portCheck: async () => {
          for (const launch of [runScene, debugScene]) {
            await assert.rejects(
              launch({
                ...shared,
                port: 3318,
                cacheDir: path.join(repoRoot, "other-archive"),
                portCheck: async () => false,
              }),
              /Static build\/run lock/
            )
          }
          return true
        },
      }),
      /Port 3317 is already listening/
    )
    await assert.rejects(
      debugScene({ ...shared, port: 3318, portCheck: async () => true }),
      /Port 3318 is already listening/
    )
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test("isPortListening detects an active loopback listener", async () => {
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  try {
    assert.equal(await isPortListening(port), true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
  assert.equal(await isPortListening(port), false)
})

test("runScene enforces static port conflict check, builds fresh export, uses --test-list and archives result", async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "cognia-pg-run-"))
  try {
    const cacheDir = path.join(tempRoot, ".cache/playground")
    const calls = []

    const fakeExec = async (cmd, args, options) => {
      calls.push({ cmd, args, env: options?.env })
      if (cmd === "pnpm" && args.includes("--list")) {
        return { exitCode: 0, stdout: makeListJson(), stderr: "" }
      }
      if (cmd === "pnpm" && args[0] === "test:e2e:build") {
        return { exitCode: 0, stdout: "built", stderr: "" }
      }
      if (cmd === "pnpm" && args.includes("playwright") && args.includes("--test-list")) {
        // Simulate Playwright writing JSON & HTML reports to isolated paths
        const jsonOut = options.env.PLAYWRIGHT_JSON_OUTPUT_NAME
        const htmlOut = options.env.PLAYWRIGHT_HTML_OUTPUT_DIR
        mkdirSync(htmlOut, { recursive: true })
        writeFileSync(path.join(htmlOut, "index.html"), "<html></html>")
        writeFileSync(
          jsonOut,
          JSON.stringify({
            suites: [
              {
                title: "web/standalone-chat.spec.ts",
                file: "web/standalone-chat.spec.ts",
                suites: [
                  {
                    title: "web — standalone chat",
                    specs: [
                      {
                        id: "spec-1",
                        title:
                          "@smoke @critical sends, streams, and restores a browser-native turn",
                        file: "web/standalone-chat.spec.ts",
                        tests: [
                          {
                            projectName: "chromium",
                            status: "expected",
                            annotations: [
                              { type: "playground-case", description: "web-chat.send-and-restore" },
                            ],
                            results: [
                              { retry: 0, status: "passed", duration: 1500, attachments: [] },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          })
        )
        return { exitCode: 0, stdout: "", stderr: "" }
      }
      if (cmd === "git" && args[0] === "rev-parse") {
        return { exitCode: 0, stdout: "abcdef123456\n", stderr: "" }
      }
      if (cmd === "git" && args[0] === "status") {
        return { exitCode: 0, stdout: "", stderr: "" }
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`)
    }

    // Conflict check rejects occupied port in static mode
    await assert.rejects(
      () =>
        runScene({
          repoRoot: tempRoot,
          cacheDir,
          sceneId: "web-chat.send-and-restore",
          mode: "static",
          port: 3000,
          exec: fakeExec,
          portCheck: async () => true,
        }),
      /Port 3000 is already listening/
    )

    // Clean static run succeeds and archives result
    const res = await runScene({
      repoRoot: tempRoot,
      cacheDir,
      sceneId: "web-chat.send-and-restore",
      mode: "static",
      port: 3123,
      exec: fakeExec,
      portCheck: async () => false,
    })

    assert.equal(res.exitCode, 0)
    assert.equal(res.mode, "static")
    assert.ok(res.jsonPath && existsSync(res.jsonPath))
    assert.ok(res.htmlDir && existsSync(path.join(res.htmlDir, "index.html")))

    const pwCall = calls.find((c) => c.args.includes("--add-reporter"))
    const discovery = calls.find((c) => c.args.includes("--list"))
    for (const call of [discovery, pwCall]) {
      assert.equal(call.env.PLAYWRIGHT_JSON_OUTPUT_FILE, "")
      assert.equal(call.env.PLAYWRIGHT_JSON_OUTPUT_DIR, "")
    }
    assert.equal(discovery.env.PLAYWRIGHT_JSON_OUTPUT_NAME, "")
    assert.equal(pwCall.env.PLAYWRIGHT_JSON_OUTPUT_NAME, res.jsonPath)
    assert.equal(pwCall.env.PLAYWRIGHT_STATIC, "1")
    assert.equal(pwCall.env.PLAYWRIGHT_REUSE_SERVER, "0")
    assert.equal(pwCall.env.PLAYWRIGHT_PORT, "3123")
    assert.equal(pwCall.env.PLAYWRIGHT_NO_SERVER, "0")
    assert.equal(pwCall.env.PLAYWRIGHT_HTML_OPEN, "never")
    assert.equal(pwCall.env.PWDEBUG, "0")

    const index = JSON.parse(readFileSync(res.indexPath, "utf8"))
    assert.equal(index.executions.length, 1)
    assert.equal(index.executions[0].mode, "static")
    assert.equal(index.executions[0].revisionVerified, true)
    assert.equal(index.caseResults[0].outcome, "passed")

    let revision = "before"
    const changed = await runScene({
      repoRoot: tempRoot,
      cacheDir,
      sceneId: "web-chat.send-and-restore",
      mode: "static",
      portCheck: async () => false,
      exec: async (command, args, options) => {
        if (args.includes("--add-reporter")) revision = "after"
        if (command === "git" && args[0] === "rev-parse") return { exitCode: 0, stdout: revision }
        return fakeExec(command, args, options)
      },
    })
    const updated = JSON.parse(readFileSync(changed.indexPath, "utf8"))
    const entry = updated.executions.find((row) => row.executionKey === changed.executionKey)
    assert.equal(entry.revisionVerified, false)
    assert.equal(entry.testedSha, "")
    assert.match(entry.revisionNote, /changed/)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test("a reused export uses the static port without crediting the current Git revision", async () => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "cognia-pg-reused-"))
  try {
    const result = await runScene({
      repoRoot,
      sceneId: "web-chat.send-and-restore",
      mode: "static",
      skipBuild: true,
      portCheck: async (port) => port === 3000,
      exec: async (cmd, args, { env }) => {
        if (cmd === "git") {
          return { exitCode: 0, stdout: args[0] === "rev-parse" ? "abc123" : "" }
        }
        if (args.includes("--list")) return { exitCode: 0, stdout: makeListJson() }
        assert.ok(args.includes("--add-reporter"))
        assert.equal(env.PLAYWRIGHT_BASE_URL, "http://localhost:3317")
        writeFileSync(env.PLAYWRIGHT_JSON_OUTPUT_NAME, JSON.stringify({ suites: [] }))
        return { exitCode: 0 }
      },
    })
    const { executions } = JSON.parse(readFileSync(result.indexPath, "utf8"))
    assert.equal(executions[0].revisionVerified, false)
    assert.equal(executions[0].testedSha, "")
    assert.equal(executions[0].buildSha, "")
    assert.match(executions[0].revisionNote, /reused/i)
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test("debugScene launches Playwright --ui with spec + project + grep (never --test-list)", async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "cognia-pg-debug-"))
  try {
    const calls = []
    const fakeExec = async (cmd, args, { env }) => {
      calls.push({ cmd, args, env })
      if (args.includes("--list")) return { exitCode: 0, stdout: makeListJson(), stderr: "" }
      return { exitCode: 0, stdout: "", stderr: "" }
    }
    const res = await debugScene({
      repoRoot: tempRoot,
      sceneId: "web-chat.send-and-restore",
      mode: "dev",
      exec: fakeExec,
    })
    assert.equal(res.archived, false)
    const uiCall = calls.find((c) => c.args.includes("--ui"))
    assert.ok(uiCall, "should invoke --ui")
    assert.equal(uiCall.env.PLAYWRIGHT_PORT, "3000")
    assert.equal(uiCall.env.PWDEBUG, undefined)
    assert.ok(!uiCall.args.includes("--test-list"), "UI mode must not pass --test-list")
    assert.ok(uiCall.args.includes("--grep"))
    assert.ok(uiCall.args.includes("tests/e2e/web/standalone-chat.spec.ts"))
    await assert.rejects(
      () =>
        debugScene({
          repoRoot: tempRoot,
          sceneId: "web-chat.send-and-restore",
          mode: "static",
          port: 0,
          exec: fakeExec,
        }),
      /port between 1 and 65535/
    )
    assert.equal(calls.filter((call) => call.args.includes("--ui")).length, 1)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test("checkCatalog distinguishes missing Storybook cache from broken references", async () => {
  const catalog = loadCatalog()
  const entry = buildTestListEntry(catalog.journeys[0].playwrightTargets[0])
  assert.ok(entry.startsWith("[chromium] › web/standalone-chat.spec.ts › "))

  const fakeExec = async (_cmd, args) => {
    if (args.includes("--list")) {
      const proj = args[args.indexOf("--project") + 1]
      const matching = catalog.journeys
        .flatMap((j) => j.playwrightTargets)
        .filter((t) => t.project === proj)
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          suites: matching.map((t) => ({
            title: t.specFileRelative,
            file: t.specFileRelative,
            specs: [
              {
                title: t.title,
                file: t.specFileRelative,
                tests: [{ projectName: t.project, results: [] }],
              },
            ],
          })),
        }),
        stderr: "",
      }
    }
    return { exitCode: 0, stdout: "", stderr: "" }
  }
  const result = await checkCatalog({
    repoRoot: process.cwd(),
    strictCache: false,
    exec: fakeExec,
  })
  assert.equal(result.ok, true)
})

test("runScene records partial execution when Playwright exits non-zero without JSON, and debugScene blocks occupied static port", async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "cognia-pg-fail-"))
  try {
    const cacheDir = path.join(tempRoot, ".cache/playground")
    const fakeExec = async (cmd, args) => {
      if (cmd === "pnpm" && args.includes("--list"))
        return { exitCode: 0, stdout: makeListJson(), stderr: "" }
      if (cmd === "git" && args[0] === "rev-parse")
        return { exitCode: 0, stdout: "fedcba987654\n", stderr: "" }
      if (cmd === "git" && args[0] === "status")
        return { exitCode: 0, stdout: " M foo.ts\n", stderr: "" }
      return { exitCode: 1, stdout: "", stderr: "crash" }
    }
    const res = await runScene({
      repoRoot: tempRoot,
      cacheDir,
      sceneId: "web-chat.send-and-restore",
      mode: "dev",
      exec: fakeExec,
    })
    assert.equal(res.exitCode, 1)
    assert.equal(res.conclusion, "failure")
    const index = JSON.parse(readFileSync(res.indexPath, "utf8"))
    assert.equal(index.executions[0].completeness, "partial")
    assert.equal(index.executions[0].worktreeDirty, true)
    assert.equal(index.executions[0].revisionVerified, false)

    await assert.rejects(
      () =>
        debugScene({
          repoRoot: tempRoot,
          cacheDir,
          sceneId: "web-chat.send-and-restore",
          mode: "static",
          exec: fakeExec,
          portCheck: async () => true,
        }),
      /Port 3317 is already listening/
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
