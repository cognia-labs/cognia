import { looksUpEarlierWrite } from "./github-write-lookup"

const NOW = Date.parse("2026-12-27T10:00:00.000Z")
const job = (actionId: string, input: Record<string, unknown> = {}, pluginId = "github-delivery") =>
  ({ pluginId, integrationId: "github", actionId, input, remoteWriteStartedAt: null }) as const

it.each([
  ["commentIssue", { marker: "<!-- a:v1:1 -->" }],
  ["commentPr", { marker: "<!-- a:v1:1 -->" }],
  ["replyToReviewComment", { marker: "<!-- a:v1:1 -->" }],
  ["updateComment", { marker: "<!-- a:v1:1 -->" }],
  ["reviewPr", { commitId: "a".repeat(40) }],
  ["reviewPrInline", { commitId: "a".repeat(40) }],
  ["openPr", { expectedBaseSha: "a".repeat(40) }],
])("%s looks for its earlier write only with the input that identifies it", (actionId, input) => {
  expect(looksUpEarlierWrite(job(actionId, input), NOW)).toBe(true)
  expect(looksUpEarlierWrite(job(actionId), NOW)).toBe(false)
})

it("trusts the Issue Loop's checkpoints and no other write", () => {
  expect(
    looksUpEarlierWrite(
      { ...job("addIncidentNote", {}, "pagerduty"), integrationId: "pagerduty" },
      NOW
    )
  ).toBe(false)
  expect(looksUpEarlierWrite(job("runIssueLoop"), NOW)).toBe(true)
  for (const actionId of ["closeIssue", "labelIssue", "updateIssue", "mergePr", "createRelease"])
    expect(looksUpEarlierWrite(job(actionId, { marker: "x" }), NOW)).toBe(false)
  expect(
    looksUpEarlierWrite(job("commentIssue", { marker: "<!-- a:v1:1 -->" }, "another-plugin"), NOW)
  ).toBe(false)
})

it("recognises a created issue only while the plugin still looks that far back", () => {
  const created = (minutesAgo: number) => ({
    ...job("createIssue"),
    remoteWriteStartedAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
  })
  expect(looksUpEarlierWrite(created(9), NOW)).toBe(true)
  expect(looksUpEarlierWrite(created(10), NOW)).toBe(false)
  expect(looksUpEarlierWrite(job("createIssue"), NOW)).toBe(false)
})
