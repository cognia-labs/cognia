import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { expect, test } from "@/tests/e2e/fixtures/test"

async function loadPlaygroundModules() {
  const adapters = await import(
    pathToFileURL(path.resolve("scripts/dev/playground/adapters.mjs")).href
  )
  const server = await import(pathToFileURL(path.resolve("scripts/dev/playground/server.mjs")).href)
  return { ...adapters, ...server }
}

async function buildSyntheticPlaygroundFixture() {
  const {
    adaptJestJUnit,
    adaptPlaywrightReport,
    adaptUntriggeredSource,
    loadCatalog,
    rebuildIndex,
    storeExecutionSnapshot,
    startPlaygroundServer,
  } = await loadPlaygroundModules()
  const tempRoot = mkdtempSync(path.join(tmpdir(), "cognia-pg-e2e-"))
  const cacheDir = path.join(tempRoot, ".cache/playground")
  const catalog = loadCatalog()

  const e2eExecution = {
    executionKey: "ci:product-e2e:9001:1",
    origin: "ci",
    source: "product-e2e",
    triggerStatus: "triggered",
    revisionVerified: true,
    revisionNote: "Associated by PR head SHA via gh",
    repository: "cognia-labs/cognia",
    workflowName: "CI/CD Pipeline",
    prNumber: 128,
    prHeadSha: "abcdef123456",
    testedSha: "abcdef123456",
    buildSha: "abcdef123456",
    worktreeDirty: false,
    mode: "ci-static",
    runId: 9001,
    runAttempt: 1,
    runUrl: "https://github.com/cognia-labs/cognia/actions/runs/9001",
    conclusion: "failure",
    completeness: "complete",
    completenessNote: "Loaded merged playwright-json.",
    contentDigest: "sha256:synthetic-e2e",
    createdAt: "2026-12-05T04:00:00.000Z",
    expiresAt: "2026-12-19T04:00:00.000Z",
  }

  const rawE2eReport = {
    suites: [
      {
        title: "web/standalone-chat.spec.ts",
        file: "web/standalone-chat.spec.ts",
        suites: [
          {
            title: "web — standalone chat",
            specs: [
              {
                id: "spec-chat-9001",
                title: "@smoke @critical sends, streams, and restores a browser-native turn",
                file: "web/standalone-chat.spec.ts",
                tests: [
                  {
                    projectName: "chromium",
                    expectedStatus: "passed",
                    status: "flaky",
                    annotations: [
                      { type: "playground-case", description: "web-chat.send-and-restore" },
                    ],
                    results: [
                      {
                        retry: 0,
                        status: "failed",
                        duration: 4820,
                        error: {
                          message:
                            'Assertion failed <img src="x" onerror="window.__xss=1"> waiting for Send button',
                        },
                        steps: [
                          {
                            title: "Send message and wait for streamed reply",
                            duration: 4100,
                            error: { message: "Expected Send button to become visible" },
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
                        duration: 2150,
                        steps: [
                          {
                            title: "Send message and wait for streamed reply",
                            duration: 1400,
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
  }

  const adaptedE2e = adaptPlaywrightReport({
    catalog,
    rawReport: rawE2eReport,
    execution: e2eExecution,
    reportArtifactMeta: {
      artifactId: 4041,
      artifactName: "playwright-report",
      availability: "downloadable",
      remoteUrl: "https://github.com/cognia-labs/cognia/actions/runs/9001",
      expiresAt: "2026-12-19T04:00:00.000Z",
      htmlReport: {
        name: "playwright-report",
        artifactId: 4041,
        artifactName: "playwright-report",
        localCachePath: null,
        remoteUrl: "https://github.com/cognia-labs/cognia/actions/runs/9001",
        availability: "downloadable",
        expiresAt: "2026-12-19T04:00:00.000Z",
      },
    },
    failOnFlaky: true,
  })
  storeExecutionSnapshot(cacheDir, {
    execution: e2eExecution,
    caseResults: adaptedE2e.caseResults,
    parsedArtifacts: 1,
    hits: adaptedE2e.hits,
    misses: adaptedE2e.misses,
  })

  const sbExecution = {
    executionKey: "ci:storybook:pr-128:abcdef123456",
    origin: "ci",
    source: "storybook",
    triggerStatus: "path-filtered",
    revisionVerified: true,
    revisionNote: "Storybook path filter skipped this PR.",
    repository: "cognia-labs/cognia",
    workflowName: "Storybook",
    prNumber: 128,
    prHeadSha: "abcdef123456",
    testedSha: "abcdef123456",
    buildSha: "",
    worktreeDirty: false,
    mode: "storybook-quality",
    runId: null,
    runAttempt: null,
    runUrl: "https://github.com/cognia-labs/cognia/pull/128",
    conclusion: "not-triggered",
    completeness: "empty",
    completenessNote: "Changed files did not match storybook.yml paths.",
    contentDigest: "",
    createdAt: "2026-12-05T03:59:00.000Z",
    expiresAt: null,
  }
  const adaptedSb = adaptUntriggeredSource({ catalog, execution: sbExecution })
  storeExecutionSnapshot(cacheDir, {
    execution: sbExecution,
    caseResults: adaptedSb.caseResults,
    parsedArtifacts: 0,
    hits: 0,
    misses: adaptedSb.misses,
  })

  const jestExecution = {
    executionKey: "ci:jest:9001:1",
    origin: "ci",
    source: "jest",
    triggerStatus: "triggered",
    revisionVerified: true,
    revisionNote: "PR Jest incremental plan.",
    repository: "cognia-labs/cognia",
    workflowName: "CI/CD Pipeline",
    prNumber: 128,
    prHeadSha: "abcdef123456",
    testedSha: "abcdef123456",
    buildSha: "",
    worktreeDirty: false,
    mode: "jest-ci",
    runId: 9001,
    runAttempt: 1,
    runUrl: "https://github.com/cognia-labs/cognia/actions/runs/9001",
    conclusion: "success",
    completeness: "complete",
    completenessNote: "Loaded 1 Jest shard.",
    contentDigest: "sha256:synthetic-jest",
    createdAt: "2026-12-05T03:58:00.000Z",
    expiresAt: "2026-12-12T03:58:00.000Z",
  }
  const adaptedJest = adaptJestJUnit({
    catalog,
    xmlDocuments: [
      `<testsuites><testsuite name="lib/unrelated/foo.test.ts" tests="1" failures="0">
        <testcase classname="foo" name="passes" time="0.1"/>
      </testsuite></testsuites>`,
    ],
    execution: jestExecution,
  })
  storeExecutionSnapshot(cacheDir, {
    execution: jestExecution,
    caseResults: adaptedJest.caseResults,
    parsedArtifacts: 1,
    hits: adaptedJest.hits,
    misses: adaptedJest.misses,
  })

  const { indexPath } = rebuildIndex({ repoRoot: tempRoot, cacheDir })
  return { tempRoot, indexPath, startPlaygroundServer }
}

test.describe("journey playground static workbench", () => {
  test("@smoke navigates journey, defaults to first failing attempt, switches retries with URL history, and neutralizes HTML payloads", async ({
    page,
  }) => {
    const fixture = await buildSyntheticPlaygroundFixture()
    const server = await fixture.startPlaygroundServer({ indexPath: fixture.indexPath, port: 0 })

    try {
      await page.goto(server.url, { waitUntil: "domcontentloaded" })

      await expect(page.getByRole("heading", { name: "Cognia Journey Playground" })).toBeVisible()

      // Storybook cards show all three mapped stories with official permalinks
      await expect(page.getByRole("link", { name: /chat-chatpane--empty-state/ })).toHaveAttribute(
        "href",
        /\/\?path=\/story\/chat-chatpane--empty-state$/
      )
      await expect(page.getByRole("link", { name: /chat-chatpane--conversation/ })).toHaveAttribute(
        "href",
        /\/\?path=\/story\/chat-chatpane--conversation$/
      )
      await expect(page.getByRole("link", { name: /chat-chatpane--error-state/ })).toHaveAttribute(
        "href",
        /\/\?path=\/story\/chat-chatpane--error-state$/
      )

      // Evidence boundary: 429 checkpoint clearly reports unmapped product E2E assertion
      await expect(
        page.getByText("No mapped product E2E assertion covers the 429 retry path yet.")
      ).toBeVisible()

      // Execution diagnosis defaults to first failing attempt (#0) of flaky product-e2e execution
      const attempt0Btn = page.getByRole("button", { name: /Attempt #0 \(failed/ })
      const attempt1Btn = page.getByRole("button", { name: /Attempt #1 \(passed/ })
      await expect(attempt0Btn).toHaveAttribute("aria-pressed", "true")
      await expect(page.getByText("Gate: gate-failed (failOnFlakyTests)")).toBeVisible()
      await expect(page.getByText("Trace retained")).toBeVisible()
      await expect(page.getByText("Send message and wait for streamed reply")).toBeVisible()
      await expect(
        page.getByText(
          "pnpm playground trace ci:product-e2e:9001:1 web-chat.send-and-restore --retry 0"
        )
      ).toBeVisible()

      // Untrusted HTML inside error message renders as literal text with zero XSS / DOM injection
      await expect(page.getByRole("alert")).toContainText('<img src="x" onerror="window.__xss=1">')
      await expect(page.locator("img")).toHaveCount(0)
      expect(await page.evaluate(() => (window as { __xss?: number }).__xss)).toBeUndefined()

      // Switch to retry #1 via keyboard-accessible button and verify URL & history back
      await attempt1Btn.focus()
      await page.keyboard.press("Enter")
      await expect(attempt1Btn).toHaveAttribute("aria-pressed", "true")
      await expect(page).toHaveURL(/retry=1/)
      await expect(page.getByText("No trace attached")).toBeVisible()

      await page.goBack()
      await expect(attempt0Btn).toHaveAttribute("aria-pressed", "true")

      // Switch execution to path-filtered Storybook and incremental-unselected Jest
      await page
        .getByRole("button", { name: /storybook · PR #128 · not-triggered \(path-filtered\)/ })
        .click()
      await expect(page.getByText("Trigger: path-filtered")).toBeVisible()

      await page.getByRole("button", { name: /jest · PR #128 · success/ }).click()
      await expect(page.getByText("Selection: incremental-unselected")).toBeVisible()

      // Cross-run stability history card renders for verified runs
      await expect(
        page.getByRole("heading", { name: /Cross-run stability & flake history/ })
      ).toBeVisible()
      await expect(page.getByText("Flaky: 100%")).toBeVisible()

      // Switch to Mobile Pair journey and verify multi-target commands & Storybook permalinks
      await page.getByRole("button", { name: /Mobile Pair: Complete Pairing/ }).click()
      await expect(page).toHaveURL(/journey=mobile-pair\.complete-and-expired-invite/)
      await expect(
        page.getByRole("link", { name: /mobile-pair-pairedstep--connected/ })
      ).toBeVisible()
      await expect(
        page.getByText("pnpm playground run mobile-pair.expired-invite", { exact: true })
      ).toBeVisible()
    } finally {
      await server.close()
      rmSync(fixture.tempRoot, { recursive: true, force: true })
    }
  })
})
