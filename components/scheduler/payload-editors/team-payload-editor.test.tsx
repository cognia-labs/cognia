import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { TeamPayloadEditor } from "./team-payload-editor"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("@/stores/squads/agent-team-store/store", () => ({ useAgentTeamStore: {} }))
jest.mock("@/stores/project/project-store", () => ({ useProjectStore: {} }))

it("keeps the selected team when toggling ultracode in the settings panel", async () => {
  const user = userEvent.setup()
  const onDraftChange = jest.fn()
  render(
    <TeamPayloadEditor
      draft={{ teamId: "team-1", ultracode: false }}
      onDraftChange={onDraftChange}
      teamsForTesting={[]}
    />
  )

  const toggle = screen.getByRole("switch")
  expect(toggle.closest("[data-surface-layer]")).toHaveAttribute("data-surface-layer", "raised")
  await user.click(toggle)
  expect(onDraftChange).toHaveBeenCalledWith({ teamId: "team-1", ultracode: true })
})
