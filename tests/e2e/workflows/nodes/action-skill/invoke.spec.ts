/**
 * E2E: action.skill.invoke — invokes a registered skill by id.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow, seedSkill } from "../../../helpers/seed-workflow"
import {
  assertLatestRunStatus,
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
  readStepOutput,
  triggerRun,
} from "../../../helpers/workflow-spec-helpers"

test.describe("workflow node — action.skill.invoke", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("replacing a skill in the picker persists its id and restores its name", async ({
    page,
  }) => {
    const skillId = await seedSkill(page, { name: "Review skill", body: "Review the draft" })
    const wfId = await seedAndOpenWorkflow(page, "action-skill-invoke")
    await assertNodeOnCanvas(page, { kind: "action.skill.invoke", label: "Invoke" })
    await openNodeInspector(page, "action.skill.invoke")
    await expect(page.locator("#ins-skillIds, [data-field=skillIds]").first()).toBeVisible()
    await page.getByTestId("si-ids-remove-skill_fixture").click()
    await page.getByTestId("si-ids-add").click()
    await page.getByRole("option", { name: "Review skill", exact: true }).click()
    await expectNodeEditSurvivesReload(page, wfId, "action.skill.invoke", {
      params: { skillIds: skillId },
    })
    await expect(page.getByTestId(`si-ids-chip-${skillId}`)).toContainText("Review skill")
    await expect(page.getByTestId("si-ids-chip-skill_fixture")).toHaveCount(0)
  })

  test("manual run resolves through the seeded skill", async ({ page }) => {
    const skillId = await seedSkill(page, { name: "E2E Skill", body: "Review changes" })
    const wfId = await seedAndOpenWorkflow(page, "action-skill-invoke", { skillIds: skillId })
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId, "succeeded")
    expect(await readStepOutput(page, wfId, "n_si")).toMatchObject({
      skills: [{ id: skillId, name: "E2E Skill" }],
      markdown: "### E2E Skill\n\nReview changes",
    })
  })
})
