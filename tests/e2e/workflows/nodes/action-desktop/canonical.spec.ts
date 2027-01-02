/**
 * E2E: canonical revision-bound desktop nodes render in the editor and survive
 * persistence. Executor contracts have co-located unit tests; native admission
 * and persisted run failures live in tauri/automation/workflow-execution.spec.ts.
 */

import { expect, test } from "@/tests/e2e/fixtures/test"
import { seedAndOpenWorkflow } from "../../../helpers/seed-workflow"
import {
  assertNodeOnCanvas,
  expectNodeEditSurvivesReload,
  openNodeInspector,
  prepareWorkflowLibrary,
} from "../../../helpers/workflow-spec-helpers"

const CASES = [
  {
    fixture: "action-desktop-list-apps",
    kind: "action.desktop.listApps",
    label: "List apps",
  },
  {
    fixture: "action-desktop-get-app-state",
    kind: "action.desktop.getAppState",
    label: "Get app state",
  },
  {
    fixture: "action-desktop-query-elements",
    kind: "action.desktop.queryElements",
    label: "Query elements",
  },
  {
    fixture: "action-desktop-expand-element",
    kind: "action.desktop.expandElement",
    label: "Expand element",
  },
  {
    fixture: "action-desktop-perform-action",
    kind: "action.desktop.performAction",
    label: "Perform action",
  },
] as const

test.describe("workflow nodes — canonical desktop automation", () => {
  test.beforeEach(prepareWorkflowLibrary)

  for (const { fixture, kind, label } of CASES) {
    test(`${kind} renders and survives reload`, async ({ page }) => {
      const workflowId = await seedAndOpenWorkflow(page, fixture)
      await assertNodeOnCanvas(page, { kind, label })
      await openNodeInspector(page, kind)
      const editor = page.locator("#gen-json")
      const params = { ...JSON.parse(await editor.inputValue()), target: "local" }
      if (kind === "action.desktop.getAppState") {
        params.options = { ...params.options, allowLaunch: false, processId: 427, windowId: 931 }
      }
      await editor.fill(JSON.stringify(params))
      await expectNodeEditSurvivesReload(page, workflowId, kind, { params })
      expect(JSON.parse(await editor.inputValue())).toEqual(params)
    })
  }
})
