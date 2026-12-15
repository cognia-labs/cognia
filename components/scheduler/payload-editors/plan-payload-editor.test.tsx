import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { PlanPayloadEditor } from "./plan-payload-editor"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))

it("keeps the selected plan when toggling replanOnFailure in the settings panel", async () => {
  const user = userEvent.setup()
  const onDraftChange = jest.fn()
  render(
    <PlanPayloadEditor
      draft={{ planId: "plan-1", replanOnFailure: false }}
      onDraftChange={onDraftChange}
      plansForTesting={[]}
    />
  )

  const toggle = screen.getByRole("switch")
  expect(toggle.closest("[data-surface-layer]")).toHaveAttribute("data-surface-layer", "raised")
  await user.click(toggle)
  expect(onDraftChange).toHaveBeenCalledWith({ planId: "plan-1", replanOnFailure: true })
})
