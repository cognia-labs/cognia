/**
 * E2E: action.character.update — editor renders + patch field persists.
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

test.describe("workflow node — action.character.update", () => {
  test.beforeEach(prepareWorkflowLibrary)

  test("seeded update node renders + characterId + patch fields render; node survives reload", async ({
    page,
  }) => {
    const wfId = await seedAndOpenWorkflow(page, "action-character-update")
    await assertNodeOnCanvas(page, { kind: "action.character.update", label: "Update" })
    await openNodeInspector(page, "action.character.update")
    await expect(page.locator("#ins-characterId, [data-field=characterId]").first()).toBeVisible()
    await expectNodeEditSurvivesReload(page, wfId, "action.character.update", {
      fields: { patchJson: '{"name":"Inspector rename"}' },
      params: { patch: { name: "Inspector rename" } },
    })
  })

  test("renames the selected character and keeps its system prompt", async ({ page }) => {
    const systemPrompt = "Preserve this prompt"
    const characterId = await seedCharacter(page, { name: "Original", systemPrompt })
    const wfId = await seedAndOpenWorkflow(page, "action-character-update", {
      characterId,
      patch: { name: "Revised" },
    })
    await triggerRun(page, { waitForStatus: false })
    await assertLatestRunStatus(page, wfId)
    expect(await readStepOutput(page, wfId, "n_upd")).toMatchObject({
      characterId,
      patched: ["name"],
    })
    expect(await readDexieRow(page, { table: "characters", key: characterId })).toMatchObject({
      name: "Revised",
      systemPrompt,
    })
  })
})
