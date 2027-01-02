import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import {
  collectCiEvidence,
  frontendImpactTriggered,
  ghJsonWithRetry,
  importReport,
  openTrace,
  pullPrEvidence,
  storybookPathsTriggered,
} from "./github.mjs"
import { selectDefaultAttempt } from "./ui/model.mjs"

test("path-filter helpers match real storybook.yml and impacts.frontend asymmetry", () => {
  // Editing app route or web E2E triggers frontend E2E, NOT Storybook
  assert.equal(frontendImpactTriggered(["app/chat/page.tsx"]), true)
  assert.equal(storybookPathsTriggered(["app/chat/page.tsx"]), false)
  assert.equal(frontendImpactTriggered(["tests/e2e/web/standalone-chat.spec.ts"]), true)
  assert.equal(storybookPathsTriggered(["tests/e2e/web/standalone-chat.spec.ts"]), false)

  // Editing .storybook config triggers Storybook, NOT frontend E2E
  assert.equal(storybookPathsTriggered([".storybook/quality-stories.json"]), true)
  assert.equal(frontendImpactTriggered([".storybook/quality-stories.json"]), false)

  // Editing a component triggers both
  assert.equal(storybookPathsTriggered(["components/chat/chat-view.tsx"]), true)
  assert.equal(frontendImpactTriggered(["components/chat/chat-view.tsx"]), true)
})

test("pullPrEvidence merges CI/CD Pipeline + Jest and marks path-filtered Storybook cleanly", async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "cognia-pg-gh-"))
  try {
    const cacheDir = path.join(tempRoot, ".cache/playground")

    const fakeGh = async (_cmd, args) => {
      const joined = args.join(" ")
      if (joined.startsWith("repo view")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ nameWithOwner: "cognia-labs/cognia" }),
          stderr: "",
        }
      }
      if (joined.startsWith("pr view 77")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            number: 77,
            headRefOid: "112233445566",
            url: "https://github.com/cognia-labs/cognia/pull/77",
            files: [{ path: "tests/e2e/web/standalone-chat.spec.ts" }],
          }),
          stderr: "",
        }
      }
      if (joined.includes("/actions/runs?head_sha=112233445566")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            workflow_runs: [
              {
                id: 5001,
                name: "CI/CD Pipeline",
                path: ".github/workflows/ci.yml",
                head_sha: "112233445566",
                run_attempt: 1,
                status: "completed",
                conclusion: "failure",
                html_url: "https://github.com/cognia-labs/cognia/actions/runs/5001",
                created_at: "2026-12-05T03:00:00Z",
              },
            ],
          }),
          stderr: "",
        }
      }
      if (joined.includes("/actions/runs/5001/artifacts")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            artifacts: [
              {
                id: 101,
                name: "playwright-json",
                expired: false,
                expires_at: "2026-12-19T03:00:00Z",
              },
              {
                id: 102,
                name: "playwright-report",
                expired: false,
                expires_at: "2026-12-19T03:00:00Z",
              },
              { id: 103, name: "jest-shard-1", expired: false, expires_at: "2026-12-12T03:00:00Z" },
            ],
          }),
          stderr: "",
        }
      }
      if (args[0] === "run" && args[1] === "download") {
        const nameIdx = args.indexOf("--name")
        const dirIdx = args.indexOf("--dir")
        const name = args[nameIdx + 1]
        const dir = args[dirIdx + 1]
        mkdirSync(dir, { recursive: true })
        if (name === "playwright-json") {
          writeFileSync(
            path.join(dir, "report.json"),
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
                          id: "chat-spec-id",
                          title:
                            "@smoke @critical sends, streams, and restores a browser-native turn",
                          file: "web/standalone-chat.spec.ts",
                          tests: [
                            {
                              projectName: "chromium",
                              status: "flaky",
                              annotations: [
                                {
                                  type: "playground-case",
                                  description: "web-chat.send-and-restore",
                                },
                              ],
                              results: [
                                {
                                  retry: 0,
                                  status: "failed",
                                  duration: 3000,
                                  error: { message: "Dexie row missing" },
                                  steps: [
                                    {
                                      title: "Verify persisted assistant row in Dexie",
                                      duration: 1000,
                                      error: { message: "Dexie row missing" },
                                    },
                                  ],
                                  attachments: [
                                    {
                                      name: "trace",
                                      contentType: "application/zip",
                                      path: "/ci/trace.zip",
                                    },
                                  ],
                                },
                                {
                                  retry: 1,
                                  status: "passed",
                                  duration: 2000,
                                  steps: [
                                    {
                                      title: "Verify persisted assistant row in Dexie",
                                      duration: 500,
                                    },
                                  ],
                                  attachments: [],
                                },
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
        } else if (name === "jest-shard-1") {
          writeFileSync(
            path.join(dir, "junit-shard-1.xml"),
            `<testsuites><testsuite name="components/chat/chat-view.test.tsx" tests="1" failures="0">
              <testcase classname="ChatPane" name="renders" time="0.2"/>
            </testsuite></testsuites>`
          )
        } else if (name === "playwright-report") {
          writeFileSync(path.join(dir, "index.html"), "<html>playwright report</html>")
        }
        return { exitCode: 0, stdout: "", stderr: "" }
      }
      throw new Error(`Unexpected gh invocation: ${joined}`)
    }

    const pulled = await pullPrEvidence({
      repoRoot: tempRoot,
      cacheDir,
      pr: 77,
      ghExec: fakeGh,
    })

    const index = JSON.parse(readFileSync(pulled.indexPath, "utf8"))
    assert.equal(index.executions.length, 3)
    const legacy = index.executions.find((e) => e.source === "product-e2e")
    assert.equal(legacy.completeness, "complete")
    assert.match(legacy.revisionNote, /no shard manifest/)

    const sbExec = index.executions.find((e) => e.source === "storybook")
    assert.equal(sbExec.triggerStatus, "path-filtered")
    assert.equal(sbExec.conclusion, "not-triggered")

    const e2eCase = index.caseResults.find((c) => c.source === "product-e2e")
    assert.equal(e2eCase.outcome, "flaky")
    assert.equal(selectDefaultAttempt(e2eCase).retryIndex, 0)

    const jestCase = index.caseResults.find((c) => c.source === "jest")
    assert.equal(jestCase.selectionStatus, "ran")
    assert.equal(jestCase.outcome, "passed")

    // Now test lazy trace launch downloading playwright-report on demand
    const traceRes = await openTrace({
      repoRoot: tempRoot,
      cacheDir,
      executionKey: "ci:product-e2e:5001:1",
      caseId: "web-chat.send-and-restore",
      dryRun: true,
      ghExec: fakeGh,
    })
    assert.equal(traceRes.viewer, "show-report")
    assert.equal(traceRes.retryIndex, 0)
    assert.equal(traceRes.testId, "chat-spec-id")
    assert.ok(traceRes.lookupHint.includes("#?testId=chat-spec-id"))
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test("only a complete shard manifest with a matching checkout verifies E2E evidence", async (t) => {
  const repoRoot = mkdtempSync(path.join(tmpdir(), "cognia-e2e-evidence-"))
  t.after(() => rmSync(repoRoot, { recursive: true, force: true }))
  const valid = {
    source: "product-e2e",
    completeness: "complete",
    buildSha: "merge-1",
    testedSha: "merge-1",
    presentShardCount: 4,
    expectedShardCount: 4,
  }
  const read = async (manifest, report = true) => {
    const files = new Map([["playground-manifest-product-e2e", manifest]])
    if (report) files.set("playwright-json", { suites: [] })
    const { index } = await collectCiEvidence({
      repoRoot,
      cacheDir: mkdtempSync(path.join(repoRoot, "cache-")),
      headSha: "head-1",
      repository: "cognia-labs/cognia",
      changedFiles: ["tests/e2e/web/chat-reading.spec.ts"],
      ghExec: async (_cmd, args) => {
        const json = (body) => ({ exitCode: 0, stdout: JSON.stringify(body), stderr: "" })
        if (args[0] === "api" && args[1].includes("actions/runs?")) {
          return json({
            workflow_runs: [
              { id: 42, name: "CI/CD Pipeline", status: "completed", conclusion: "success" },
            ],
          })
        }
        if (args[0] === "api" && args[1].includes("/artifacts")) {
          return json({ artifacts: [...files.keys()].map((name, id) => ({ name, id: id + 1 })) })
        }
        assert.deepEqual(args.slice(0, 2), ["run", "download"])
        const dir = args[args.indexOf("--dir") + 1]
        mkdirSync(dir, { recursive: true })
        const body = files.get(args[args.indexOf("--name") + 1])
        writeFileSync(path.join(dir, "report.json"), JSON.stringify(body))
        return json({})
      },
    })
    return index.executions.find((entry) => entry.source === "product-e2e")
  }
  const complete = await read(valid)
  assert.equal(complete.completeness, "complete")
  assert.match(complete.revisionNote, /verified buildSha=merge-1/)
  for (const invalid of [
    { ...valid, completeness: "partial" },
    {
      ...valid,
      buildSha: "",
      completenessNote: "All 4 shards verified on single build (unknown).",
    },
    { ...valid, testedSha: "other" },
    { ...valid, presentShardCount: 3 },
    null,
  ]) {
    const result = await read(invalid)
    assert.equal(result.completeness, "partial")
    assert.doesNotMatch(result.revisionNote, /verified buildSha/)
    assert.doesNotMatch(result.completenessNote, /verified on single build/)
  }
  const missingReport = await read(valid, false)
  assert.equal(missingReport.completeness, "empty")
  assert.doesNotMatch(missingReport.revisionNote, /verified buildSha/)
})

test("importReport marks missing metadata as revision unverified", () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "cognia-pg-import-"))
  try {
    const cacheDir = path.join(tempRoot, ".cache/playground")
    const reportFile = path.join(tempRoot, "pw.json")
    writeFileSync(reportFile, JSON.stringify({ suites: [] }), "utf8")

    const res = importReport({
      repoRoot: tempRoot,
      cacheDir,
      source: "product-e2e",
      reportPath: reportFile,
    })
    assert.equal(res.revisionVerified, false)
    const index = JSON.parse(readFileSync(res.indexPath, "utf8"))
    assert.equal(index.executions[0].revisionVerified, false)
    assert.ok(index.executions[0].revisionNote.includes("unverified"))
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test("ghJsonWithRetry retries transient failures once and stops immediately on 401 unauthorized", async () => {
  let transientCalls = 0
  const recovered = await ghJsonWithRetry(["api", "repos/a/b"], process.cwd(), async () => {
    transientCalls += 1
    if (transientCalls === 1) return { exitCode: 1, stdout: "", stderr: "502 Bad Gateway" }
    return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: "" }
  })
  assert.deepEqual(recovered, { ok: true })
  assert.equal(transientCalls, 2)

  let authCalls = 0
  await assert.rejects(
    () =>
      ghJsonWithRetry(["api", "repos/a/b"], process.cwd(), async () => {
        authCalls += 1
        return { exitCode: 1, stdout: "", stderr: "HTTP 401 Unauthorized" }
      }),
    /401 Unauthorized/
  )
  assert.equal(authCalls, 1)
})

test("openTrace rejects expired or trace-free attempts with actionable errors", async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "cognia-pg-trace-err-"))
  try {
    const cacheDir = path.join(tempRoot, ".cache/playground")
    const pwJson = path.join(tempRoot, "pw.json")
    writeFileSync(
      pwJson,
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
                    id: "spec-no-trace",
                    title: "@smoke @critical sends, streams, and restores a browser-native turn",
                    file: "web/standalone-chat.spec.ts",
                    tests: [
                      {
                        projectName: "chromium",
                        status: "expected",
                        annotations: [
                          { type: "playground-case", description: "web-chat.send-and-restore" },
                        ],
                        results: [{ retry: 0, status: "passed", duration: 1200, attachments: [] }],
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
    const imp = importReport({
      repoRoot: tempRoot,
      cacheDir,
      source: "product-e2e",
      reportPath: pwJson,
    })
    await assert.rejects(
      () =>
        openTrace({
          repoRoot: tempRoot,
          cacheDir,
          executionKey: imp.executionKey,
          caseId: "web-chat.send-and-restore",
          dryRun: true,
        }),
      /did not retain a trace attachment/
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
