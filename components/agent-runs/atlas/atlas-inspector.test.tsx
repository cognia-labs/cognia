/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

import type { RunCollaborationSource } from "@/lib/execution/run-collaboration-source"
import { atlasSourceFixture, minute, WithAtlas } from "./atlas-fixture"
import { AtlasInspector } from "./atlas-inspector"
import type { AtlasSelection } from "./atlas-view"

jest.mock("@/hooks/agent-runs/use-run-collaboration", () => ({
  useRunMaterial: () => ({ status: "loading" }),
}))

const onSelect = jest.fn()
const inspect = (
  selection: AtlasSelection,
  { at, ...patch }: Partial<RunCollaborationSource> & { at?: number } = {}
) =>
  render(
    <WithAtlas source={atlasSourceFixture(patch)} at={at}>
      {(view) => (
        <AtlasInspector
          {...view}
          runId="run"
          selection={selection}
          onSelect={onSelect}
          onClose={jest.fn()}
        />
      )}
    </WithAtlas>
  )

it("a stage: how far it is, and its tasks", () => {
  inspect({ kind: "stage", id: "stage:Reproduce" })
  expect(screen.getByRole("region", { name: "Details of Reproduce" })).toHaveTextContent("1/1 done")
  fireEvent.click(screen.getByRole("button", { name: /Reproduce the blank page/ }))
  expect(onSelect).toHaveBeenCalledWith({ kind: "task", id: "t1" })
})

it("a task: what it waits for", () => {
  inspect({ kind: "task", id: "t3" })
  fireEvent.click(screen.getByRole("button", { name: /Fix the font loading/ }))
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "task", id: "t2" })
})

it("a task in a replay: only what existed then", () => {
  inspect({ kind: "task", id: "t1" }, { at: minute(2) })
  expect(screen.queryByRole("button", { name: /Smallest sample/ })).not.toBeInTheDocument()
  expect(screen.queryByText("No sample")).not.toBeInTheDocument()
})

it("a result without text or an address is named, and nothing to press", () => {
  const [material] = atlasSourceFixture().materials
  inspect(
    { kind: "task", id: "t1" },
    { materials: [{ ...material, hasContent: false, status: "failed" }] }
  )
  expect(screen.getByText(/Smallest sample/)).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: /Smallest sample/ })).not.toBeInTheDocument()
})

it("a member: what they did, and the words they sent", () => {
  inspect({ kind: "member", id: "qa" })
  const region = screen.getByRole("region", { name: "Details of Tester" })
  expect(region).toHaveTextContent("Idle")
  expect(region).toHaveTextContent("The sample is attached")
  expect(region).toHaveTextContent("Delivered")
})

it("a message whose text was not kept says so", () => {
  const source = atlasSourceFixture()
  inspect(
    { kind: "member", id: "qa" },
    {
      events: source.events.map((event) =>
        event.kind === "peer_message"
          ? { ...event, payload: { ...event.payload, text: undefined, withheld: true } }
          : event
      ) as RunCollaborationSource["events"],
    }
  )
  expect(screen.queryByText(/The sample is attached/)).not.toBeInTheDocument()
  expect(screen.getByText(/^The text is withheld/)).toBeInTheDocument()
})

it("a dock: what links the two, when it was settled, and the way there", () => {
  const [dock] = atlasSourceFixture().docks
  inspect({ kind: "dock", id: dock.id }, { docks: [{ ...dock, settledAt: minute(3) }] })
  expect(screen.getByRole("region", { name: "Details of Triage" })).toHaveTextContent(
    "2026-12-23T09:03:00.000Z"
  )
  expect(screen.getByRole("link", { name: "Open that run" })).toBeInTheDocument()
})
