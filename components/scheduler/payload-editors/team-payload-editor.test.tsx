import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { TeamPayloadEditor } from "./team-payload-editor"

jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("@/stores/squads/agent-team-store/store", () => ({
  useAgentTeamStore: {
    getState: () => ({
      teams: {
        here: { id: "here", name: "Here", projectId: "ws" },
        there: { id: "there", name: "There", projectId: "other" },
        shared: { id: "shared", name: "Shared" },
      },
    }),
  },
}))

it("offers the Squads of the workspace the schedule goes to (W06)", async () => {
  const user = userEvent.setup()
  const editor = (workspaceId?: string) => (
    <TeamPayloadEditor
      draft={{ teamId: "", ultracode: false }}
      onDraftChange={jest.fn()}
      workspaceId={workspaceId}
    />
  )
  const names = async () => {
    await user.click(await screen.findByRole("combobox"))
    const found = screen.getAllByRole("option").map((option) => option.textContent)
    await user.keyboard("{Escape}")
    return found.slice(1)
  }
  const { rerender } = render(editor("ws"))
  expect(await names()).toEqual(["Here (here)", "Shared (shared)"])
  rerender(editor())
  expect(await names()).toHaveLength(3)
})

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
