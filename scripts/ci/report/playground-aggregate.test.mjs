import assert from "node:assert/strict"
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { aggregateCiPlayground, renderPlaygroundSummary } from "./playground-aggregate.mjs"

function makeFakeGh({
  ciDone,
  sbDone,
  manifestPartial = false,
  sbExpired = false,
  changedFiles = [],
}) {
  return async (_cmd, args) => {
    const joined = args.join(" ")
    if (joined.includes("/pulls/55/files")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify(changedFiles.map((filename) => ({ filename }))),
        stderr: "",
      }
    }
    if (joined.includes("/actions/runs?head_sha=")) {
      const workflow_runs = []
      if (ciDone) {
        workflow_runs.push({
          id: 8001,
          name: "CI/CD Pipeline",
          path: ".github/workflows/ci.yml",
          head_sha: "abc123def456",
          run_attempt: 2,
          status: "completed",
          conclusion: "failure",
          html_url: "https://github.com/cognia-labs/cognia/actions/runs/8001",
          created_at: "2026-12-05T05:00:00Z",
        })
      }
      if (sbDone) {
        workflow_runs.push({
          id: 8002,
          name: "Storybook",
          path: ".github/workflows/storybook.yml",
          head_sha: "abc123def456",
          run_attempt: 1,
          status: "completed",
          conclusion: "success",
          html_url: "https://github.com/cognia-labs/cognia/actions/runs/8002",
          created_at: "2026-12-05T04:55:00Z",
        })
      }
      return { exitCode: 0, stdout: JSON.stringify({ workflow_runs }), stderr: "" }
    }
    if (joined.includes("/actions/runs/8001/artifacts")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          artifacts: [
            { id: 1, name: "playwright-json", expired: false, expires_at: "2026-12-19T05:00:00Z" },
            {
              id: 2,
              name: "playwright-report",
              expired: false,
              expires_at: "2026-12-19T05:00:00Z",
            },
            {
              id: 3,
              name: "playground-manifest-product-e2e",
              expired: false,
              expires_at: "2026-12-19T05:00:00Z",
            },
          ],
        }),
        stderr: "",
      }
    }
    if (joined.includes("/actions/runs/8002/artifacts")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          artifacts: [
            {
              id: 4,
              name: "storybook-quality",
              expired: sbExpired,
              expires_at: "2026-12-12T04:55:00Z",
            },
          ],
        }),
        stderr: "",
      }
    }
    if (args[0] === "run" && args[1] === "download") {
      const name = args[args.indexOf("--name") + 1]
      const dir = args[args.indexOf("--dir") + 1]
      mkdirSync(dir, { recursive: true })
      if (name === "playground-manifest-product-e2e") {
        writeFileSync(
          path.join(dir, "manifest.json"),
          JSON.stringify({
            schemaVersion: 1,
            source: "product-e2e",
            testedSha: "merge-sha-9999",
            buildSha: "merge-sha-9999",
            completeness: manifestPartial ? "partial" : "complete",
            completenessNote: manifestPartial
              ? "Partial E2E merge: missing shards: mobile-pixel-7:2."
              : "All 4 shards verified on single build (merge-sha-9999).",
            presentShardCount: manifestPartial ? 3 : 4,
            expectedShardCount: 4,
          })
        )
      } else if (name === "playwright-json") {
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
                        id: "spec-8001",
                        title:
                          "@smoke @critical sends, streams, and restores a browser-native turn",
                        file: "web/standalone-chat.spec.ts",
                        tests: [
                          {
                            projectName: "chromium",
                            status: "flaky",
                            annotations: [
                              { type: "playground-case", description: "web-chat.send-and-restore" },
                            ],
                            results: [
                              {
                                retry: 0,
                                status: "failed",
                                duration: 3100,
                                error: { message: "Send button missing" },
                                steps: [
                                  {
                                    title: "Send message and wait for streamed reply",
                                    duration: 2500,
                                    error: { message: "Send button missing" },
                                  },
                                ],
                                attachments: [
                                  {
                                    name: "trace",
                                    contentType: "application/zip",
                                    path: "/ci/t.zip",
                                  },
                                ],
                              },
                              { retry: 1, status: "passed", duration: 1900, attachments: [] },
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
      } else if (name === "storybook-quality") {
        writeFileSync(
          path.join(dir, "playground-manifest.json"),
          JSON.stringify({
            schemaVersion: 1,
            source: "storybook",
            testedSha: "merge-sha-9999",
            storySelectionCount: 37,
          })
        )
        writeFileSync(
          path.join(dir, "results.json"),
          JSON.stringify({
            suites: [
              {
                title: "workshop.spec.ts",
                file: "workshop.spec.ts",
                specs: [
                  {
                    id: "sb-1",
                    title:
                      "@smoke @a11y chat-chatpane--error-state renders, completes play and passes WCAG",
                    file: "workshop.spec.ts",
                    tests: [
                      {
                        projectName: "en-light",
                        status: "expected",
                        annotations: [
                          { type: "storybook-id", description: "chat-chatpane--error-state" },
                        ],
                        results: [{ retry: 0, status: "passed", duration: 600, attachments: [] }],
                      },
                    ],
                  },
                ],
              },
            ],
          })
        )
      }
      return { exitCode: 0, stdout: "", stderr: "" }
    }
    throw new Error(`Unexpected gh args: ${joined}`)
  }
}

test("aggregateCiPlayground joins both workflows with manifest verification and renders Markdown summary", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cognia-pg-agg-"))
  try {
    const outIndex = path.join(dir, "out/index.json")
    const outSummary = path.join(dir, "out/summary.md")
    const res = await aggregateCiPlayground({
      repoRoot: process.cwd(),
      cacheDir: path.join(dir, "cache"),
      repository: "cognia-labs/cognia",
      headSha: "abc123def456",
      prNumber: 55,
      triggeringWorkflow: "CI/CD Pipeline",
      outIndex,
      outSummary,
      changedFiles: ["components/chat/chat-view.tsx"],
      ghExec: makeFakeGh({
        ciDone: true,
        sbDone: true,
        changedFiles: ["components/chat/chat-view.tsx"],
      }),
    })

    assert.ok(existsSync(outIndex))
    assert.ok(existsSync(outSummary))
    const e2e = res.index.executions.find((e) => e.source === "product-e2e")
    assert.equal(e2e.testedSha, "merge-sha-9999")
    assert.equal(e2e.buildSha, "merge-sha-9999")
    assert.equal(e2e.completeness, "complete")
    const sb = res.index.executions.find((e) => e.source === "storybook")
    assert.equal(sb.conclusion, "success")
    assert.ok(res.markdown.includes("PR #55"))
    assert.ok(res.markdown.includes("pnpm playground pull --pr 55"))
    assert.ok(res.markdown.includes("trace retained"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("aggregateCiPlayground handles partial arrival, expired storybook artifact, and partial E2E shards cleanly", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cognia-pg-agg-partial-"))
  try {
    const res = await aggregateCiPlayground({
      repoRoot: process.cwd(),
      cacheDir: path.join(dir, "cache"),
      repository: "cognia-labs/cognia",
      headSha: "abc123def456",
      prNumber: 55,
      triggeringWorkflow: "Storybook",
      ghExec: makeFakeGh({
        ciDone: true,
        sbDone: true,
        manifestPartial: true,
        sbExpired: true,
        changedFiles: ["components/chat/chat-view.tsx"],
      }),
    })

    const e2e = res.index.executions.find((e) => e.source === "product-e2e")
    assert.equal(e2e.completeness, "partial")
    assert.equal(res.index.stats.partialExecutions, 1)
    assert.ok(
      res.index.sourceErrors.some((e) => e.source === "storybook" && e.reasonCode === "expired")
    )
    const md = renderPlaygroundSummary(res.index, { prNumber: 55, headSha: "abc123def456" })
    assert.ok(md.includes("expired"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("aggregateCiPlayground marks Storybook as path-filtered when only app/ changed and Storybook never ran", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cognia-pg-agg-filter-"))
  try {
    const res = await aggregateCiPlayground({
      repoRoot: process.cwd(),
      cacheDir: path.join(dir, "cache"),
      repository: "cognia-labs/cognia",
      headSha: "abc123def456",
      prNumber: 55,
      ghExec: makeFakeGh({
        ciDone: true,
        sbDone: false,
        changedFiles: ["app/page.tsx"],
      }),
    })
    const sb = res.index.executions.find((e) => e.source === "storybook")
    assert.equal(sb.triggerStatus, "path-filtered")
    assert.equal(sb.conclusion, "not-triggered")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
