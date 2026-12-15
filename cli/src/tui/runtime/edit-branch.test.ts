import { bufferFromText } from "../input/buffer"
import type { Cell, TuiAction } from "../state/types"
import { applyEditBranch, openEditBranch, type EditBranchDeps } from "./edit-branch"

const cells: Cell[] = [
  { id: "u1", kind: "user", text: "first", turn: 0 },
  { id: "a1", kind: "assistant", raw: "one" },
  { id: "u2", kind: "user", text: "second", turn: 1 },
  { id: "a2", kind: "assistant", raw: "two" },
]
const edit = { target: 2, text: "second, edited" }
const draftBack = [
  { type: "EDIT_CLEAR" },
  { type: "INPUT_SET", buffer: bufferFromText("second, edited") },
]

function deps(over: Partial<EditBranchDeps> = {}) {
  const actions: TuiAction[] = []
  const all = {
    cells,
    sessionId: "s1",
    locale: "en" as const,
    dispatch: (action: TuiAction) => void actions.push(action),
    fork: jest.fn(() => true),
    cut: jest.fn(async () => true),
    send: jest.fn(async () => {}),
    ...over,
  }
  return { ...all, actions }
}

describe("openEditBranch", () => {
  it("asks where the edit goes, changing nothing yet", () => {
    const { dispatch, actions } = deps()
    openEditBranch(cells, edit, dispatch, "en")
    expect(actions).toEqual([
      {
        type: "OVERLAY_OPEN",
        overlay: { kind: "editBranch", target: 2, text: "second, edited", index: 0 },
      },
    ])
  })

  it("hands the text back when the message is no saved turn of this session", () => {
    const { dispatch, actions } = deps()
    const unsaved: Cell[] = [{ id: "u", kind: "user", text: "projected" }]
    openEditBranch(unsaved, { target: 0, text: "second, edited" }, dispatch, "en")
    expect(actions[0]).toMatchObject({ type: "NOTICE", severity: "warn" })
    expect((actions[0] as { message: string }).message).toContain("cannot be edited here")
    expect(actions.slice(1)).toEqual(draftBack)
  })
})

describe("applyEditBranch", () => {
  it("forks before the edited turn and sends the edit there, leaving this session alone", async () => {
    const d = deps()
    await applyEditBranch("fork", edit, d)
    expect(d.fork).toHaveBeenCalledWith("s1", { keepUserTurns: 1, prompt: "second, edited" })
    expect(d.cut).not.toHaveBeenCalled()
    // The edit is sent by the new session, never by this one.
    expect(d.send).not.toHaveBeenCalled()
    expect(d.actions[0]).toEqual({ type: "EDIT_CLEAR" })
    expect((d.actions[1] as { message: string }).message).toContain(
      "This conversation is unchanged"
    )
  })

  it("hands the text back when the fork could not open", async () => {
    const d = deps({ fork: jest.fn(() => false) })
    await applyEditBranch("fork", edit, d)
    expect(d.actions).toEqual(draftBack)
    expect(d.send).not.toHaveBeenCalled()
  })

  it("cuts this session in place, then sends the edit here", async () => {
    const order: string[] = []
    const d = deps({
      cut: jest.fn(async () => {
        order.push("cut")
        return true
      }),
      send: jest.fn(async () => {
        order.push("send")
      }),
    })
    await applyEditBranch("cut", edit, d)
    expect(d.cut).toHaveBeenCalledWith(2, cells)
    expect(order).toEqual(["cut", "send"])
    expect(d.send).toHaveBeenCalledWith("second, edited")
    expect(d.fork).not.toHaveBeenCalled()
  })

  it("never sends after a refused cut", async () => {
    const d = deps({ cut: jest.fn(async () => false) })
    await applyEditBranch("cut", edit, d)
    expect(d.send).not.toHaveBeenCalled()
    expect(d.actions).toEqual(draftBack)
  })

  it("keeps editing: the text returns, the target stays, nothing is written", async () => {
    const d = deps()
    await applyEditBranch("keep", edit, d)
    expect(d.actions).toEqual([{ type: "INPUT_SET", buffer: bufferFromText("second, edited") }])
    expect(d.fork).not.toHaveBeenCalled()
    expect(d.cut).not.toHaveBeenCalled()
  })

  it("refuses either branch once the target is no saved turn", async () => {
    const d = deps({ cells: [{ id: "x", kind: "assistant", raw: "moved" }] })
    await applyEditBranch("fork", { target: 0, text: "second, edited" }, d)
    expect(d.fork).not.toHaveBeenCalled()
    expect(d.actions[0]).toMatchObject({ type: "NOTICE", severity: "warn" })
    expect(d.actions.slice(1)).toEqual(draftBack)
  })
})
