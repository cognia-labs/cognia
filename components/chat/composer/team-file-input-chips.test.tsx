/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

import { useChatStore } from "@/stores/chat"
import { useComposerTeamInputsStore } from "@/stores/chat/composer-team-inputs-store"
import type { TeamFileRunInput } from "@/types/team-files"

import { ComposerSessionProvider } from "./composer-session-context"
import { TeamFileInputChips } from "./team-file-input-chips"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `t:${key}:${JSON.stringify(values)}` : `t:${key}`,
}))

const input = (path: string): TeamFileRunInput => ({
  workspaceId: "ws_1",
  workspaceName: "Design",
  entryId: `tfe_${path}`,
  versionId: `tfv_${path}`,
  path,
  byteLength: 1,
  sha256: "a".repeat(64),
  mediaType: "text/plain",
})

beforeEach(() => {
  useComposerTeamInputsStore.setState({ inputs: {} })
  useChatStore.getState().clear()
  useChatStore.getState().setActiveSession("focused")
})

it("renders nothing while no team file is staged", () => {
  render(<TeamFileInputChips />)
  expect(screen.queryByTestId("composer-team-file-chip")).toBeNull()
})

it("shows one chip per staged file in the focused conversation", () => {
  useComposerTeamInputsStore.getState().add("focused", [input("data/a.csv"), input("b.md")])
  render(<TeamFileInputChips />)
  const chips = screen.getAllByTestId("composer-team-file-chip")
  expect(chips).toHaveLength(2)
  expect(chips[0]).toHaveTextContent("a.csv")
  expect(chips[0]).toHaveTextContent("Design")
  expect(chips[0]).toHaveAttribute(
    "title",
    't:chipTitle:{"workspace":"Design","path":"data/a.csv"}'
  )
})

it("removes exactly the dismissed file, in the named pane", () => {
  useComposerTeamInputsStore.getState().add("focused", [input("kept.md")])
  useComposerTeamInputsStore.getState().add("side", [input("a.md"), input("b.md")])
  render(
    <ComposerSessionProvider value="side">
      <TeamFileInputChips />
    </ComposerSessionProvider>
  )
  fireEvent.click(screen.getAllByTestId("composer-team-file-remove")[0]!)
  const { inputs } = useComposerTeamInputsStore.getState()
  expect(inputs.side?.map((staged) => staged.path)).toEqual(["b.md"])
  expect(inputs.focused?.map((staged) => staged.path)).toEqual(["kept.md"])
})
