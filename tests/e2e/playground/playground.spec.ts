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

  // An older run of the same source where the chat test passed first time: the comparison baseline
  const olderExecution = {
    ...e2eExecution,
    executionKey: "ci:product-e2e:9000:1",
    prNumber: 127,
    runId: 9000,
    runUrl: "https://github.com/cognia-labs/cognia/actions/runs/9000",
    conclusion: "success",
    contentDigest: "sha256:synthetic-e2e-older",
    createdAt: "2026-12-04T04:00:00.000Z",
  }
  const olderReport = structuredClone(rawE2eReport)
  const olderTest = olderReport.suites[0].suites[0].specs[0].tests[0]
  olderTest.status = "expected"
  olderTest.results = [{ retry: 0, status: "passed", duration: 2100, steps: [], attachments: [] }]
  const adaptedOlder = adaptPlaywrightReport({
    catalog,
    rawReport: olderReport,
    execution: olderExecution,
    failOnFlaky: true,
  })
  storeExecutionSnapshot(cacheDir, {
    execution: olderExecution,
    caseResults: adaptedOlder.caseResults,
    parsedArtifacts: 1,
    hits: adaptedOlder.hits,
    misses: adaptedOlder.misses,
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

  /** What a finished local run or pull does: store one more execution and rebuild the index. */
  const recordAnotherExecution = () => {
    const execution = {
      ...jestExecution,
      executionKey: "ci:jest:9002:1",
      runId: 9002,
      contentDigest: "sha256:synthetic-jest-2",
      createdAt: "2026-12-05T05:00:00.000Z",
    }
    const adapted = adaptJestJUnit({ catalog, xmlDocuments: [], execution })
    storeExecutionSnapshot(cacheDir, {
      execution,
      caseResults: adapted.caseResults,
      parsedArtifacts: 0,
      hits: adapted.hits,
      misses: adapted.misses,
    })
    rebuildIndex({ repoRoot: tempRoot, cacheDir })
  }

  return { tempRoot, indexPath, startPlaygroundServer, recordAnotherExecution }
}

test.describe("journey playground static workbench", () => {
  test("@smoke overview, route, diagnosis, comparison, keyboard, theme and live reload", async ({
    page,
  }) => {
    const fixture = await buildSyntheticPlaygroundFixture()
    const server = await fixture.startPlaygroundServer({ indexPath: fixture.indexPath, port: 0 })
    const consoleErrors: string[] = []
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text())
    })

    try {
      await page.goto(server.url, { waitUntil: "domcontentloaded" })
      await expect(page.getByRole("heading", { name: "Cognia Journey Playground" })).toBeVisible()

      // The overview is the landing page: every journey with its checkpoint route
      await expect(page.getByRole("heading", { name: "Overview", level: 2 })).toBeVisible()
      await expect(page.getByText(/\d+ journeys map \d+ E2E tests/)).toBeVisible()
      const board = page.getByRole("list", { name: "Journeys", exact: true })
      const chatStop = (n: number, title: string) =>
        board.getByRole("button", { name: new RegExp(`^Checkpoint ${n}, ${title}:`) })
      await expect(chatStop(2, "Send message and receive streamed reply")).toHaveAccessibleName(
        /: Flaky\. Show its evidence\.$/
      )

      // A status tile filters the board and the sidebar alike; pressing it again clears it
      const journeyNav = page.getByRole("navigation", { name: "Journey list" })
      const flakyTile = page
        .getByRole("group", { name: "Show journeys by status" })
        .getByRole("button", { name: /Flaky/ })
      await flakyTile.click()
      await expect(flakyTile).toHaveAttribute("aria-pressed", "true")
      await expect(board.getByRole("link", { name: /Mobile Pair/ })).toHaveCount(0)
      await expect(journeyNav.getByRole("link", { name: /Mobile Pair/ })).toHaveCount(0)
      await flakyTile.click()
      await expect(board.getByRole("link", { name: /Mobile Pair/ })).toBeVisible()

      // The sidebar status filter narrows the list
      const statusFilter = page.getByRole("group", { name: "Filter by status" })
      await statusFilter.getByRole("button", { name: /Flaky/ }).click()
      await expect(journeyNav.getByRole("link", { name: /Web Chat: Send/ })).toBeVisible()
      await expect(journeyNav.getByRole("link", { name: /Mobile Pair/ })).toHaveCount(0)
      await statusFilter.getByRole("button", { name: /^All/ }).click()

      // A stop on the board opens its journey at that checkpoint
      await chatStop(4, "Handle 429 rate-limit error and retry").click()
      await expect(page).toHaveURL(/journey=web-chat\.send-and-restore/)
      await expect(
        page
          .getByRole("region", { name: "Checkpoints" })
          .getByText("Handle 429 rate-limit error and retry")
      ).toBeInViewport()
      const chatLink = journeyNav.getByRole("link", { name: /Web Chat: Send, Stream Reply/ })
      await expect(chatLink).toHaveAttribute("aria-current", "page")
      await expect(chatLink.getByRole("img", { name: "Flaky" })).toBeVisible()

      // The route: lane pips per stop, and a stop leads to its checkpoint row
      const route = page.getByRole("list", { name: "Checkpoints in journey order" })
      await expect(
        route.getByRole("img", { name: "Product E2E: latest run flaky" }).first()
      ).toBeVisible()
      await route.getByRole("button", { name: /Checkpoint 4, Handle 429 rate-limit error/ }).click()
      const checkpoints = page.getByRole("region", { name: "Checkpoints" })
      await expect(checkpoints.getByText("Handle 429 rate-limit error and retry")).toBeInViewport()
      await expect(
        checkpoints.getByRole("img", { name: "Latest run: flaky" }).first()
      ).toBeVisible()
      await expect(
        checkpoints.getByText("No mapped product E2E assertion covers the 429 retry path yet.")
      ).toBeVisible()

      // Storybook states link to their official permalinks
      for (const storyId of [
        "chat-chatpane--empty-state",
        "chat-chatpane--conversation",
        "chat-chatpane--error-state",
      ]) {
        await expect(page.getByRole("link", { name: storyId })).toHaveAttribute(
          "href",
          new RegExp(`/\\?path=/story/${storyId}$`)
        )
      }

      // Evidence opens on the run behind the status and its first failing attempt
      const evidence = page.getByRole("region", { name: "Evidence" })
      await expect(page.getByLabel("Execution")).toHaveValue("ci:product-e2e:9001:1")
      const attempt0 = page.getByRole("button", { name: /#0 failed/ })
      const attempt1 = page.getByRole("button", { name: /#1 passed/ })
      await expect(attempt0).toHaveAttribute("aria-pressed", "true")
      await expect(evidence.getByText("gate: gate-failed (failOnFlakyTests)")).toBeVisible()
      await expect(evidence.getByText("retained", { exact: true })).toBeVisible()
      await expect(
        evidence.getByText("Send message and wait for streamed reply", { exact: true })
      ).toBeVisible()
      await expect(
        evidence.getByText(
          "pnpm playground trace ci:product-e2e:9001:1 web-chat.send-and-restore --retry 0 --project chromium",
          { exact: true }
        )
      ).toBeVisible()
      await expect(evidence.getByRole("button", { name: "Copy error" })).toBeVisible()

      // Untrusted HTML inside the CI error message renders as literal text
      await expect(
        page.getByText('<img src="x" onerror="window.__xss=1">', { exact: false })
      ).toBeVisible()
      await expect(page.locator("img")).toHaveCount(0)
      expect(await page.evaluate(() => (window as { __xss?: number }).__xss)).toBeUndefined()

      // Keyboard selection keeps focus on the re-rendered control and lands in history
      await attempt1.focus()
      await page.keyboard.press("Enter")
      await expect(attempt1).toHaveAttribute("aria-pressed", "true")
      await expect(attempt1).toBeFocused()
      await expect(page).toHaveURL(/retry=1/)
      await expect(evidence.getByText("none attached", { exact: true })).toBeVisible()
      await page.goBack()
      await expect(attempt0).toHaveAttribute("aria-pressed", "true")

      // Comparing with the older passing run of the same source
      await page.getByLabel("Compare with").selectOption("ci:product-e2e:9000:1")
      await expect(page).toHaveURL(/vs=ci%3Aproduct-e2e%3A9000%3A1/)
      await expect(evidence.getByRole("heading", { name: "Changes between runs" })).toBeVisible()
      await expect(evidence.getByText("Became flaky: 1")).toBeVisible()
      await evidence.getByRole("button", { name: "Stop comparing" }).click()
      await expect(evidence.getByText("Became flaky: 1")).toHaveCount(0)

      // Unselected sources explain why the target has no attempts
      await page.getByLabel("Execution").selectOption("ci:storybook:pr-128:abcdef123456")
      await expect(evidence.getByText("path-filtered", { exact: true })).toBeVisible()
      await expect(
        evidence.getByText("The workflow's path filter skipped this run.").first()
      ).toBeVisible()
      await page.getByLabel("Execution").selectOption("ci:jest:9001:1")
      await expect(evidence.getByText("selection: incremental-unselected")).toBeVisible()
      await expect(
        evidence.getByText("The incremental Jest plan did not select this file.")
      ).toBeVisible()

      // Cross-run history: one passing and one flaky verified run
      const stability = page.getByRole("region", { name: "Stability" })
      await expect(
        stability.getByRole("img", { name: "2 runs: 1 passed, 1 flaky, 0 failed" })
      ).toBeVisible()
      await expect(stability.getByText("50%").first()).toBeVisible()

      // Theme: the button and `t` cycle system → light → dark → system
      await page.getByRole("button", { name: "System theme" }).click()
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light")
      await page.keyboard.press("t")
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark")
      await page.keyboard.press("t")
      await expect(page.locator("html")).not.toHaveAttribute("data-theme", /.+/)

      // Shortcuts: `?` opens the sheet, Escape closes it, `j` moves to the next journey
      await page.keyboard.press("?")
      const shortcuts = page.getByRole("dialog", { name: "Keyboard shortcuts" })
      await expect(shortcuts).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(shortcuts).toBeHidden()
      await page.keyboard.press("j")
      await expect(page).toHaveURL(/journey=mobile-pair\.complete-and-expired-invite/)
      await expect(
        page.getByRole("link", { name: "mobile-pair-pairedstep--connected" })
      ).toBeVisible()
      await expect(
        page.getByText("pnpm playground run mobile-pair.expired-invite", { exact: true })
      ).toBeVisible()
      await page
        .getByRole("group", { name: "Run mode" })
        .getByRole("button", { name: "Playwright UI" })
        .click()
      await expect(
        page.getByText("pnpm playground debug mobile-pair.expired-invite", { exact: true })
      ).toBeVisible()

      // `o` returns to the overview
      await page.keyboard.press("o")
      await expect(page.getByRole("heading", { name: "Overview", level: 2 })).toBeVisible()
      await expect(page).not.toHaveURL(/journey=/)

      // Surface filter and search narrow the sidebar; a journey without stories says so
      await page.getByLabel("Surface", { exact: true }).selectOption("mobile-viewport")
      await expect(journeyNav.getByRole("link", { name: /Mobile Fleet & Devices/ })).toBeVisible()
      await expect(journeyNav.getByRole("link", { name: /Workflows: Manual Trigger/ })).toHaveCount(
        0
      )
      await page.getByLabel("Surface", { exact: true }).selectOption("all")
      await page.locator("body").click({ position: { x: 1, y: 1 } })
      await page.keyboard.press("/")
      await expect(page.getByRole("searchbox", { name: "Filter journeys" })).toBeFocused()
      await page.keyboard.type("workflow")
      await journeyNav.getByRole("link", { name: /Workflows: Manual Trigger/ }).click()
      await expect(
        page.getByText("No Storybook quality stories are mapped to this journey yet.")
      ).toBeVisible()

      // A rebuilt index is picked up without a reload
      fixture.recordAnotherExecution()
      await expect(page.getByText("Index rebuilt with 1 new execution.")).toBeVisible({
        timeout: 15_000,
      })
      await expect(page.locator("#index-meta")).toContainText("5 executions")

      expect(consoleErrors).toEqual([])
    } finally {
      await server.close()
      rmSync(fixture.tempRoot, { recursive: true, force: true })
    }
  })
})
