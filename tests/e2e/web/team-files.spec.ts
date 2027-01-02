import { expect, test, type Page } from "@/tests/e2e/fixtures/test"
import { FakeTeamFilesServer } from "@/lib/team-files/testing/fake-team-files-server"
import { completedOnboarding, ensureAppMounted, setCogniaSettings } from "../helpers/db-reset"
import { BASE_URL, installCollabScenario, ORG_ID, USER_ID } from "../helpers/shared-chat"

const workspace = "default"
const name = "review.txt"
const workspaces = `/v1/orgs/${ORG_ID}/workspaces`
const files = `${workspaces}/${workspace}/team-files`
const orgRequests = `/v1/orgs/${ORG_ID}/team-files/access-requests`

test.use({ serviceWorkers: "block" })

async function installTeamFiles(page: Page, role: "member" | "maintainer" = "member") {
  await installCollabScenario(page)
  const server = new FakeTeamFilesServer({
    orgId: ORG_ID,
    userId: USER_ID,
    workspaces: [{ id: workspace, name: "Release team", role, featureState: "available" }],
    now: Date.now,
  })
  const writes: Array<{ path: string; body: unknown; status: number }> = []
  await page.route(
    (url) =>
      url.origin === BASE_URL &&
      (url.pathname === workspaces ||
        url.pathname.startsWith(files) ||
        url.pathname === orgRequests),
    async (route) => {
      const request = route.request()
      const method = request.method()
      if (new URL(request.url()).pathname === orgRequests && method !== "GET")
        return route.fallback()
      const response = await server.collabFetch(request.url(), {
        method,
        headers: request.headers(),
        body: request.postData(),
      })
      if (method !== "GET") {
        writes.push({
          path: new URL(request.url()).pathname,
          body: request.postDataJSON(),
          status: response.status,
        })
      }
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()),
      })
    }
  )
  return { server, writes }
}

test("@critical Team Files refuses a stale deletion and restores the newer version from Trash", async ({
  page,
}) => {
  const { server, writes } = await installTeamFiles(page)
  const original = server.seed(workspace, name, Buffer.from("First draft"))
  const entry = `${files}/entries/${original.id}`
  const revised = Buffer.from("Reviewed draft")
  await ensureAppMounted(page, { onboarding: "completed" })
  await setCogniaSettings(page, completedOnboarding)
  await page.goto("/files", { waitUntil: "domcontentloaded" })

  const places = page.getByTestId("team-files-places")
  const team = places.getByRole("button", { name: "Release team", exact: true })
  const card = page
    .getByTestId("files-body")
    .getByRole("button", { name: `Open ${name}`, exact: true })
  const act = async (action: string) => {
    await page.getByRole("button", { name: `More actions for ${name}`, exact: true }).click()
    await page.getByRole("menuitem", { name: action, exact: true }).click()
  }
  await team.click()
  await expect(card).toBeVisible()
  server.beforeNext(/^POST .*\/trash$/, () => server.seed(workspace, name, revised))
  await act("Move to Trash")
  await expect(
    page.getByText("Someone changed this file in the meantime. Try again.", { exact: true })
  ).toBeVisible()
  await expect(card).toBeVisible()
  expect(writes).toEqual([{ path: `${entry}/trash`, body: { baseRevision: 1 }, status: 409 }])
  expect(server.read(workspace, name)).toEqual(revised)

  await page.reload({ waitUntil: "domcontentloaded" })
  await team.click()
  await expect(card).toBeVisible()
  await act("Move to Trash")
  await expect(page.getByText(`Moved “${name}” to the Trash.`, { exact: true })).toBeVisible()
  await expect(card).toHaveCount(0)
  expect(server.live(workspace, name)).toBeNull()
  await places.getByRole("button", { name: "Trash", exact: true }).click()
  await expect(card).toBeVisible()
  await act("Restore")
  await expect(page.getByText("Restored 1 item.", { exact: true })).toBeVisible()
  await expect(card).toHaveCount(0)

  await page.reload({ waitUntil: "domcontentloaded" })
  await team.click()
  await expect(card).toBeVisible()
  expect(writes.slice(1)).toEqual([
    { path: `${entry}/trash`, body: { baseRevision: 2 }, status: 200 },
    { path: `${entry}/restore`, body: { baseRevision: 3 }, status: 200 },
  ])
  expect(server.live(workspace, name)).toMatchObject({ id: original.id, revision: 4 })
  expect(server.read(workspace, name)).toEqual(revised)
})

test("@critical a Team Files maintainer grants only read access and denies a second request", async ({
  page,
}) => {
  const { server, writes } = await installTeamFiles(page, "maintainer")
  const original = server.seed(workspace, name, Buffer.from("Release notes"))
  const now = Date.now()
  for (const [id, requesterUserId, reason] of [
    ["audit", "usr_bob", "Audit the release notes"],
    ["rewrite", "usr_carol", "Rewrite the release notes"],
  ] as const) {
    server.accessRequests.set(id, {
      id,
      workspaceId: workspace,
      resourceKind: "entry",
      resourceId: original.id,
      resourcePath: name,
      requesterUserId,
      requestedPermission: "write",
      reason,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    })
  }

  await ensureAppMounted(page, { entry: "/files", onboarding: "completed" })
  const open = page
    .getByTestId("team-files-places")
    .getByRole("button", { name: "Access requests" })
  const dialog = page.getByRole("dialog", { name: "Access requests" })
  const rows = dialog.getByRole("listitem")
  const empty = dialog.getByText("Nothing is waiting for you.", { exact: true })
  await open.click()
  await expect(rows).toHaveCount(2)
  const audit = rows.filter({ hasText: "Audit the release notes" })
  await expect(audit.getByRole("link", { name: `Release team / ${name}` })).toBeVisible()
  await audit.getByRole("button", { name: "Options" }).click()
  const permission = audit.getByRole("combobox", { name: "Permission to give" })
  await expect(permission).toHaveText("Write")
  await permission.click()
  await page.getByRole("option", { name: "Read", exact: true }).click()
  await audit
    .getByRole("textbox", { name: /Optional note to the requester/ })
    .fill("  For review only  ")
  await audit.getByRole("button", { name: "Approve" }).click()
  await expect(audit).toHaveCount(0)
  const rewrite = rows.filter({ hasText: "Rewrite the release notes" })
  await rewrite.getByRole("button", { name: "Deny" }).click()
  await expect(empty).toBeVisible()

  expect(writes).toEqual([
    {
      path: `${files}/access-requests/audit/review`,
      status: 200,
      body: { decision: "approve", permission: "read", note: "For review only" },
    },
    { path: `${files}/access-requests/rewrite/review`, status: 200, body: { decision: "deny" } },
  ])
  const approved = server.accessRequests.get("audit")
  expect(approved).toMatchObject({
    status: "approved",
    reviewedByUserId: USER_ID,
    reviewNote: "For review only",
    grantedPermission: "read",
    grantId: expect.any(String),
  })
  expect(server.accessRequests.get("rewrite")).toMatchObject({
    status: "denied",
    reviewedByUserId: USER_ID,
  })
  expect([...server.grants.values()]).toMatchObject([
    {
      id: approved?.grantId,
      workspaceId: workspace,
      resourceKind: "entry",
      resourceId: original.id,
      granteeUserId: "usr_bob",
      grantedByUserId: USER_ID,
      permission: "read",
    },
  ])

  const previous = server.requests.length
  await page.reload({ waitUntil: "domcontentloaded" })
  await open.click()
  await expect(empty).toBeVisible()
  expect(server.requests.slice(previous)).toContain(`GET ${orgRequests}?status=pending`)
})
