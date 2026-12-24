/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import type { RunCollaborationSource } from "@/lib/execution/run-collaboration-source"
import { atlasSourceFixture, minute, WithAtlas } from "./atlas-fixture"
import { AtlasInspector } from "./atlas-inspector"
import type { AtlasSelection, GiveTask } from "./atlas-view"

jest.mock("@/hooks/agent-runs/use-run-collaboration", () => ({
  useRunMaterial: () => ({ status: "loading" }),
}))

const onSelect = jest.fn()
const inspect = (
  selection: AtlasSelection,
  {
    at,
    onGive,
    ...patch
  }: Partial<RunCollaborationSource> & { at?: number; onGive?: GiveTask } = {}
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
          onGive={onGive}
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

describe("giving a task to another member", () => {
  const label = "Give it to…"
  const choose = (name: string) => {
    fireEvent.click(screen.getByRole("combobox", { name: label }))
    fireEvent.click(within(screen.getByRole("listbox")).getByText(name))
  }

  it("offers the other members, never the lead, and sends the choice at once", async () => {
    const onGive = jest.fn<ReturnType<GiveTask>, Parameters<GiveTask>>(async () => ({ ok: true }))
    inspect({ kind: "task", id: "t3" }, { onGive })
    fireEvent.click(screen.getByRole("combobox", { name: label }))
    expect(screen.getAllByRole("option").map((item) => item.textContent)).toEqual([
      "Tester",
      "Front end",
      "Renderer",
    ])
    fireEvent.click(screen.getByRole("option", { name: "Renderer" }))
    await waitFor(() => expect(screen.getByRole("combobox")).toBeEnabled())
    expect(onGive).toHaveBeenCalledWith("t3", "rd")
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("says why the Host did not take it, with the code to approve there", async () => {
    const onGive = jest
      .fn<ReturnType<GiveTask>, Parameters<GiveTask>>()
      .mockResolvedValueOnce({ ok: false, reason: "started" })
      .mockResolvedValueOnce({ ok: false, reason: "consent", consentCode: "ABC" })
    inspect({ kind: "task", id: "t3" }, { onGive })
    choose("Renderer")
    expect(await screen.findByText(/^Somebody already started it/)).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole("combobox")).toBeEnabled())
    choose("Renderer")
    expect(await screen.findByText("ABC")).toBeInTheDocument()
  })

  it("is not offered for a task somebody works on, in a replay, or when the run is over", () => {
    const onGive: GiveTask = async () => ({ ok: true })
    const views = [
      inspect({ kind: "task", id: "t2" }, { onGive }),
      inspect({ kind: "task", id: "t3" }, { onGive, at: minute(2) }),
      inspect({ kind: "task", id: "t3" }),
    ]
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument()
    for (const view of views) view.unmount()
  })
})

it("a task its holder offered: whom it was offered to", () => {
  const source = atlasSourceFixture()
  const events = source.events.map((event) =>
    event.kind === "plan_recorded"
      ? {
          ...event,
          payload: {
            ...event.payload,
            tasks: event.payload.tasks.map((task) =>
              task.id === "t3"
                ? { ...task, assignedTo: "qa", status: "claimed", offeredTo: "rd" }
                : task
            ),
          },
        }
      : event
  )
  inspect({ kind: "task", id: "t3" }, { events })
  expect(screen.getByText("Offered to").nextElementSibling).toHaveTextContent("Renderer")
})
