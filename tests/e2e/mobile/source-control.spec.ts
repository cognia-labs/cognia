import type { GitRepoSnapshot, GitStatus } from "@cognia/plugin-contract/types/git/index"
import { gitTargetFromRemote } from "@/lib/git/target"
import type { HostFeatureManifestV2 } from "@/lib/platform/host-feature-manifest"
import { expect, test as base, type Page } from "@/tests/e2e/fixtures/test"
import { createSourceControlRepo } from "../helpers/source-control-repo"
import { bootstrapMirroredPhone, mockV2BaseUrl } from "./companion-fixture"

type Repo = ReturnType<typeof createSourceControlRepo>

const test = base.extend<{ repo: Repo }>({
  repo: async ({}, provideRepo) => {
    const repo = createSourceControlRepo()
    try {
      await provideRepo(repo)
    } finally {
      repo.dispose()
    }
  },
})

test.use({ serviceWorkers: "block" })

const workspaceId = "review-workspace"
const relativePath = "docs"
const target = gitTargetFromRemote(workspaceId, relativePath)
const operations = [
  "git_workspace_list",
  "git_snapshot",
  "git_diff_file",
  "git_stage",
  "git_unstage",
  "host_admin_lease_issue",
]

/** The pairing server issues the leases. Only fixed operations on this test's repo reach Git. */
async function openReview(
  page: Page,
  repo: Repo,
  { canApprove, missing }: { canApprove: boolean; missing?: () => boolean }
) {
  const leases = new Map<string, string>()
  const writeKeys = new Set<string>()
  const writes: string[] = []
  const reads: boolean[] = []
  const snapshots: GitStatus[] = []
  const state = {
    isRepo: true,
    rootDir: relativePath,
    detachedHead: false,
    operationInProgress: null,
  }
  await page.route(`${mockV2BaseUrl()}/api/_rpc/**`, async (route) => {
    const request = route.request()
    const command = new URL(request.url()).pathname.split("/").pop()!
    if (request.method() !== "POST") return route.continue()
    if (command === "host_feature_manifest") {
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      const payload = (await response.json()) as { result: HostFeatureManifestV2 }
      const feature = "source-control.git" as const
      payload.result.features[feature] = { version: 1, operations }
      payload.result.operations.push(
        ...operations.map((name) => ({
          name,
          feature,
          featureVersion: 1,
          healthy: true,
        }))
      )
      payload.result.deviceGrants = [
        ...(payload.result.deviceGrants ?? []),
        "workspace.read",
        "git.write",
        ...(canApprove ? ["host.admin"] : []),
      ]
      return route.fulfill({ response, json: payload })
    }
    if (!operations.includes(command)) return route.continue()
    const body = request.postDataJSON()
    if (command === "host_admin_lease_issue") {
      expect(canApprove).toBe(true)
      expect(body.operations).toEqual([expect.stringMatching(/^git_(un)?stage$/)])
      expect(body.ttlSeconds).toBe(120)
      const response = await route.fetch()
      expect(response.ok()).toBe(true)
      const { result } = await response.json()
      leases.set(result.token, body.operations[0])
      return route.fulfill({ response })
    }
    const reply = (result: unknown) =>
      route.fulfill({
        headers: { "access-control-allow-origin": request.headers().origin ?? "*" },
        json: { requestId: command, result },
      })
    if (command === "git_workspace_list") {
      return reply([{ workspaceId, displayName: "Review", repositoryState: state }])
    }
    expect(body.workspaceId).toBe(workspaceId)
    expect(body.relativePath).toBe(relativePath)
    expect(body.repoPath).toBeUndefined()
    if (command === "git_snapshot") {
      expect(request.headers()["idempotency-key"]).toBeUndefined()
      if (missing?.()) {
        const detail = "Review workspace is temporarily unavailable"
        return route.fulfill({
          status: 400,
          headers: { "access-control-allow-origin": request.headers().origin ?? "*" },
          json: {
            status: 400,
            code: "git:notFound",
            detail,
            details: { gitError: { kind: "notFound", detail } },
            requestId: command,
            retryable: false,
          },
        })
      }
      const status = repo.status()
      snapshots.push(status)
      return reply({
        repoState: state,
        status,
        branches: [],
        stashes: [],
        conflicts: [],
        worktrees: [],
        stackParents: [],
      } satisfies GitRepoSnapshot)
    }
    if (command === "git_diff_file") {
      expect(body.path).toBe(repo.path)
      expect(typeof body.staged).toBe("boolean")
      reads.push(body.staged)
      return reply(repo.diff(body.staged))
    }
    expect(body.paths).toEqual([repo.path])
    expect(body.hunkPatch).toBeNull()
    expect(leases.get(body.adminLease)).toBe(command)
    leases.delete(body.adminLease)
    const key = request.headers()["idempotency-key"]
    expect(key).toBeTruthy()
    expect(writeKeys.has(key)).toBe(false)
    writeKeys.add(key)
    if (command === "git_stage") repo.stage()
    else if (command === "git_unstage") repo.unstage()
    writes.push(command)
    return reply(null)
  })

  const query = new URLSearchParams({ root: target, path: repo.path })
  await bootstrapMirroredPhone(page, {}, `/source-control?${query}`)
  return { writes, reads, snapshots }
}

async function checkDiff(page: Page, path: string) {
  const drawer = page.getByRole("dialog", { name: path })
  await expect(drawer).toContainText("old draft")
  await expect(drawer).toContainText("ready to review")
  await page.keyboard.press("Escape")
  await expect(drawer).toBeHidden()
}

test("@critical a paired phone opens a changed file, stages it and restores only the index", async ({
  page,
  repo,
}) => {
  const { reads, writes, snapshots } = await openReview(page, repo, { canApprove: true })
  await checkDiff(page, repo.path)
  expect(reads).toContain(false)
  const changed = page.getByTestId("change-group-changes").getByTestId(`change-item-${repo.path}`)
  const staged = page.getByTestId("change-group-staged").getByTestId(`change-item-${repo.path}`)
  const before = repo.read()
  expect(before.index).toBe(before.head)
  expect(before.working).not.toBe(before.index)

  await changed.getByRole("button", { name: "Stage Changes", exact: true }).click()
  await expect(staged).toBeVisible()
  await expect(changed).toHaveCount(0)
  expect(snapshots.at(-1)).toMatchObject({ staged: [{ path: repo.path }], changes: [] })
  expect(repo.read()).toEqual({ ...before, index: before.working })
  await staged.getByText(repo.path, { exact: true }).click()
  await checkDiff(page, repo.path)
  expect(reads).toContain(true)

  await staged.getByRole("button", { name: "Unstage Changes", exact: true }).click()
  await expect(changed).toBeVisible()
  await expect(staged).toHaveCount(0)
  expect(snapshots.at(-1)).toMatchObject({ staged: [], changes: [{ path: repo.path }] })
  expect(repo.read()).toEqual(before)
  expect(writes).toEqual(["git_stage", "git_unstage"])
})

test("a paired phone without approval permission can inspect the diff but cannot stage it", async ({
  page,
  repo,
}) => {
  const before = repo.read()
  const { writes, snapshots } = await openReview(page, repo, { canApprove: false })
  await checkDiff(page, repo.path)
  const changes = page.getByTestId("change-group-changes")
  await expect(changes.getByText(repo.path, { exact: true })).toBeVisible()
  await expect(changes.getByRole("button", { name: "Stage All Changes" })).toBeDisabled()
  await expect(changes.getByRole("button", { name: "Stage Changes", exact: true })).toHaveCount(0)
  expect(snapshots.at(-1)).toMatchObject({ staged: [], changes: [{ path: repo.path }] })
  expect(writes).toEqual([])
  expect(repo.read()).toEqual(before)
})

test("a failed repository read can be retried after closing the linked diff", async ({
  page,
  repo,
}) => {
  let missing = true
  const before = repo.read()
  const { writes, snapshots } = await openReview(page, repo, {
    canApprove: true,
    missing: () => missing,
  })
  await checkDiff(page, repo.path)
  const failure = page.getByTestId("sc-mobile-load-error")
  await expect(failure).toContainText("Could not load this repository")
  await expect(failure).toContainText("Review workspace is temporarily unavailable")
  const stage = page.getByRole("button", { name: "Stage Changes", exact: true })
  await expect(stage).toHaveCount(0)
  expect(snapshots).toEqual([])
  missing = false
  await failure.getByRole("button", { name: "Retry" }).click()
  await expect(stage).toBeEnabled()
  await expect(failure).toHaveCount(0)
  expect(snapshots.at(-1)).toMatchObject({ staged: [], changes: [{ path: repo.path }] })
  expect(writes).toEqual([])
  expect(repo.read()).toEqual(before)
})
