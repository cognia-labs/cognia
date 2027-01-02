import type { SnapshotNode } from "./protocol"
import { readPageText } from "./page-text"

const node = (name: string, value?: string) => ({ name, value }) as SnapshotNode

it("joins what the nodes say, with the value of a control, and leaves out empty ones", () => {
  expect(readPageText({ nodes: [node("Title"), node(" "), node("State", "open")] }, 10)).toEqual({
    text: "Title\nState: open",
    nodeCount: 3,
    truncated: false,
  })
})

it("says when it cut the page, or when the snapshot already had", () => {
  expect(readPageText({ nodes: [node("a"), node("b")] }, 1)).toEqual({
    text: "a",
    nodeCount: 1,
    truncated: true,
  })
  expect(readPageText({ nodes: [node("a")], truncated: true }, 5).truncated).toBe(true)
})
