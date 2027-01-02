/**
 * E2E: action.team.create — real executor writes a Dexie teams row.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { readDexieRow } from "../../../helpers/db-reset"
import { seedAndOpenWorkflow, seedCharacter } from "../../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
  readStepOutput,
  triggerRun,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — action.team.create", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded team create renders + name + description fields render; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "action-team-create")
    await assertNodeOnCanvas(page, { kind: "action.team.create", label: "Create" })
    await openNodeInspector(page, "action.team.create")
    await expect(page.locator("#ins-name, [data-field=name]").first()).toBeVisible()
    await expect(page.locator("#ins-description, [data-field=description]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "action.team.create", {
      fields: { name: "Review circle", description: "Review workflow changes" },
    })
  })

  test("manual runs create and rename a group chat without losing its member", async ({ page }) => {
    const characterId = await seedCharacter(page, { name: "E2E member" })
    const members = [{ characterId, role: "member" }]
    const wfId = await seedAndOpenWorkflow(page, "action-team-create", { members })
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    const output = (await readStepOutput(page, wfId, "n_tc")) as { teamId: string }
    expect(output).toMatchObject({ teamId: expect.any(String), name: "E2E Team" })
    expect(await readDexieRow(page, { table: "teams", key: output.teamId })).toMatchObject({
      name: "E2E Team",
      description: "demo",
      members,
      orchestration: "mention_round_robin",
    })
    const updateId = await seedAndOpenWorkflow(page, "action-team-update", {
      teamId: output.teamId,
      patch: { name: "Renamed room" },
    })
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, updateId)
    expect(await readStepOutput(page, updateId, "n_tu")).toMatchObject({
      teamId: output.teamId,
      patched: ["name"],
    })
    expect(await readDexieRow(page, { table: "teams", key: output.teamId })).toMatchObject({
      name: "Renamed room",
      description: "demo",
      members,
    })
  })
})
