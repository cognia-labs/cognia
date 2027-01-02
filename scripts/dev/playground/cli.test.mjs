import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { runCli } from "./cli.mjs"

function captureStream() {
  let buf = ""
  return {
    write: (chunk) => {
      buf += String(chunk)
    },
    text: () => buf,
  }
}

test("run and debug only override the runner's port when requested", async () => {
  for (const command of ["run", "debug"]) {
    const requests = []
    const capture = async ({ mode, port }) => {
      requests.push({ mode, port })
      return { mode, exitCode: 0 }
    }
    for (const flags of [[], ["--static"], ["--static", "--port", "3000"]]) {
      const code = await runCli([command, "web-chat.send-and-restore", ...flags], {
        stdout: captureStream(),
        stderr: captureStream(),
        runScene: capture,
        debugScene: capture,
      })
      assert.equal(code, 0)
    }
    assert.deepEqual(requests, [
      { mode: "dev", port: undefined },
      { mode: "static", port: undefined },
      { mode: "static", port: 3000 },
    ])
  }
})

test("CLI open --no-serve rebuilds index.json and emits bounded stats", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cognia-pg-cli-"))
  const stdout = captureStream()
  const stderr = captureStream()
  try {
    process.exitCode = 0
    const code = await runCli(["open", "--no-serve", "--cache-dir", path.join(dir, "cache")], {
      repoRoot: process.cwd(),
      stdout,
      stderr,
    })
    assert.equal(code, 0)
    assert.ok(existsSync(path.join(dir, "cache/index.json")))
    assert.ok(stdout.text().includes("index built in"))
  } finally {
    process.exitCode = 0
    rmSync(dir, { recursive: true, force: true })
  }
})

test("CLI import and trace --dry-run round-trip cleanly", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "cognia-pg-cli-imp-"))
  const stdout = captureStream()
  const stderr = captureStream()
  try {
    const cacheDir = path.join(dir, "cache")
    const traceFile = path.join(dir, "trace.zip")
    writeFileSync(traceFile, "PK-fake-zip")
    const pwJson = path.join(dir, "pw.json")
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
                    id: "spec-1",
                    title: "@smoke @critical sends, streams, and restores a browser-native turn",
                    file: "web/standalone-chat.spec.ts",
                    tests: [
                      {
                        projectName: "chromium",
                        status: "unexpected",
                        annotations: [
                          { type: "playground-case", description: "web-chat.send-and-restore" },
                        ],
                        results: [
                          {
                            retry: 0,
                            status: "failed",
                            duration: 2200,
                            error: { message: "boom" },
                            attachments: [
                              { name: "trace", contentType: "application/zip", path: traceFile },
                            ],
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

    process.exitCode = 0
    const impCode = await runCli(
      ["import", "--source", "product-e2e", "--report", pwJson, "--cache-dir", cacheDir],
      { repoRoot: process.cwd(), stdout, stderr }
    )
    assert.equal(impCode, 0)
    const match = stdout.text().match(/imported (\S+)/)
    assert.ok(match, "should log execution key")

    const traceOut = captureStream()
    const traceCode = await runCli(
      ["trace", match[1], "web-chat.send-and-restore", "--cache-dir", cacheDir, "--dry-run"],
      { repoRoot: process.cwd(), stdout: traceOut, stderr }
    )
    assert.equal(traceCode, 0)
    assert.ok(traceOut.text().includes("playwright show-trace"))
    assert.ok(traceOut.text().includes(traceFile))
  } finally {
    process.exitCode = 0
    rmSync(dir, { recursive: true, force: true })
  }
})

test("CLI coverage emits JSON system health summary", async () => {
  const stdout = captureStream()
  const stderr = captureStream()
  process.exitCode = 0
  const code = await runCli(["coverage", "--json"], {
    repoRoot: process.cwd(),
    stdout,
    stderr,
  })
  assert.equal(code, 0)
  const parsed = JSON.parse(stdout.text())
  assert.equal(parsed.playground.journeys, 13)
  assert.equal(parsed.governance.expiredExceptions.length, 0)
})
