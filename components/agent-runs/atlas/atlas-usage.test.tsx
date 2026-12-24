/** @jest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react"

import { breakDownRunCalls, type RunModelCallRow } from "@/lib/db/run-model-calls"
import type { RunCollaborationSource } from "@/lib/execution/run-collaboration-source"
import { atlasSourceFixture, minute, WithAtlas } from "./atlas-fixture"
import { AtlasUsageDetail } from "./atlas-usage"

const call = (id: string, over: Partial<RunModelCallRow>): RunModelCallRow => ({
  id,
  runId: "execution:team:run-1",
  phase: "work",
  at: minute(1),
  durationMs: 1_000,
  outcome: "ok",
  model: "small",
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  ...over,
})
const CALLS = [
  call("c1", { phase: "plan", memberId: "lead", inputTokens: 1_000, model: "big" }),
  call("c2", { memberId: "qa", taskId: "t1", inputTokens: 2_500, cacheReadTokens: 8_000 }),
  call("c3", { memberId: "rd", taskId: "t2", inputTokens: 500 }),
  call("c4", { phase: "review", memberId: "lead", taskId: "t1", inputTokens: 1_000 }),
]

const onSelect = jest.fn()
function show(
  calls: readonly RunModelCallRow[] = CALLS,
  { at, run }: { at?: number; run?: Partial<RunCollaborationSource["run"]> } = {}
) {
  const source = atlasSourceFixture()
  return render(
    <WithAtlas
      source={{ ...source, run: { ...source.run, ...run }, calls: breakDownRunCalls(calls) }}
      at={at}
    >
      {(view) => <AtlasUsageDetail {...view} onSelect={onSelect} />}
    </WithAtlas>
  )
}
const list = (title: string) =>
  within(screen.getByRole("heading", { name: title }).parentElement!).getAllByRole("listitem")

it("splits the same total by kind of work, member, task and model", () => {
  show()
  expect(screen.getByText("5K of 20K tokens")).toBeInTheDocument()
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25")
  expect(screen.getByText(/^4 model calls/)).toBeInTheDocument()
  expect(screen.getByText(/8K read from the provider's cache/)).toBeInTheDocument()
  expect(list("By kind of work").map((row) => row.textContent)).toEqual([
    expect.stringMatching(/^Tasks3K/),
    expect.stringMatching(/^Planning1K/),
    expect.stringMatching(/^Reviewing1K/),
  ])
  expect(list("By member")).toHaveLength(3)
  expect(list("By model")).toHaveLength(2)
  // A review is part of what its task took.
  expect(list("By task")[0]).toHaveTextContent(/^Reproduce the blank page3\.5K/)
})

it("leads to the member or task a row is about", () => {
  show()
  fireEvent.click(screen.getByRole("button", { name: /Fix the font loading/ }))
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "task", id: "t2" })
  fireEvent.click(screen.getByRole("button", { name: /Tester/ }))
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "member", id: "qa" })
})

it("warns near the limit and at it", () => {
  const { unmount } = show(CALLS, { run: { maxTokens: 6_000 } })
  expect(screen.getByRole("status")).toHaveTextContent("Close to the limit.")
  unmount()
  show(CALLS, { run: { maxTokens: 5_000 } })
  expect(screen.getByRole("status")).toHaveTextContent("The limit is reached.")
})

it("says what is not known", () => {
  show(
    [...CALLS, call("c5", { unmeasured: true }), call("rest", { rest: true, inputTokens: 100 })],
    { at: minute(2), run: { maxTokens: undefined } }
  )
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument()
  expect(screen.getByText(/^at least 5 model calls/)).toBeInTheDocument()
  expect(screen.getByText(/1 calls? reported no usage/)).toBeInTheDocument()
  expect(screen.getByText(/covers the whole run/)).toBeInTheDocument()
})

it("keeps a long list short, and says what the rest holds", () => {
  show(Array.from({ length: 11 }, (_, i) => call(`c${i}`, { model: `m${i}`, inputTokens: 1_000 })))
  const rows = list("By model")
  expect(rows).toHaveLength(9)
  expect(rows.at(-1)).toHaveTextContent("3 more: 3K")
})

it("shows nothing for a run whose calls were not recorded", () => {
  const { container } = show([])
  expect(container).toBeEmptyDOMElement()
})

it("says how much of the run has no record of its calls", () => {
  show(CALLS, { run: { tokens: 7_000 } })
  expect(screen.getByText("7K of 20K tokens")).toBeInTheDocument()
  expect(screen.getByText(/^2K tokens were not recorded call by call/)).toBeInTheDocument()
})
