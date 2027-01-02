/**
 * E2E: action.skill.upsert — creates or updates a skill via the executor.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { readDexieRow } from "../../../helpers/db-reset"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
  readStepOutput,
  triggerRun,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — action.skill.upsert", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded skill upsert renders + name + body fields render; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "action-skill-upsert")
    await assertNodeOnCanvas(page, { kind: "action.skill.upsert", label: "Upsert" })
    await openNodeInspector(page, "action.skill.upsert")
    await expect(page.locator("#ins-name, [data-field=name]").first()).toBeVisible()
    await expect(page.locator("#ins-content, [data-field=content]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "action.skill.upsert", {
      fields: { name: "Workflow Review", content: "Review every changed file" },
    })
  })

  test("a second workflow updates the skill created by the first", async ({ page }) => {
    const wfId = await seedAndOpenWorkflow(page, "action-skill-upsert")
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    const created = (await readStepOutput(page, wfId, "n_su")) as { skillId: string }
    expect(created).toMatchObject({ skillId: expect.stringMatching(/^skill_/), action: "created" })
    const readSkill = () => readDexieRow(page, { table: "skills", key: created.skillId })
    expect(await readSkill()).toMatchObject({ name: "E2E Skill", content: "do thing" })

    const updateId = await seedAndOpenWorkflow(page, "action-skill-upsert", {
      skillId: created.skillId,
      content: "Revised instructions",
    })
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, updateId)
    expect(await readStepOutput(page, updateId, "n_su")).toMatchObject({
      skillId: created.skillId,
      action: "updated",
    })
    expect(await readSkill()).toMatchObject({ name: "E2E Skill", content: "Revised instructions" })
  })
})
