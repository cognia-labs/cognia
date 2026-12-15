import {
  INITIAL_CURSOR,
  clearFocus,
  closeFind,
  currentMatch,
  focusedCell,
  isFindActive,
  moveCursor,
  nextMatch,
  openFind,
  prevMatch,
  refreshFind,
  setFindQuery,
  type CursorState,
} from "./transcript-cursor"
import { findInCells } from "../format/scrollback-search"
import type { Cell } from "../state/types"

/** The cell id of every hit, materialised for assertions. */
const hitIds = (s: CursorState): string[] =>
  s.find ? s.find.matches.slice(0, s.find.matches.total).map((m) => m.cellId) : []

const cells: Cell[] = [
  { id: "a", kind: "user", text: "hello world" },
  { id: "b", kind: "assistant", raw: "the world is round\nand wide" },
  { id: "c", kind: "user", text: "goodbye" },
]

describe("transcript-cursor", () => {
  describe("find lifecycle", () => {
    it("opens with an empty query and no matches", () => {
      const s = openFind(INITIAL_CURSOR)
      expect(isFindActive(s)).toBe(true)
      expect(s.find).toMatchObject({ query: "", index: 0 })
      expect(s.find?.matches.total).toBe(0)
      expect(currentMatch(s)).toBeNull()
    })

    it("openFind is a no-op when already open", () => {
      const once = openFind(INITIAL_CURSOR)
      expect(openFind(once)).toBe(once)
    })

    it("setFindQuery computes matches and focuses the first hit", () => {
      const s = setFindQuery(openFind(INITIAL_CURSOR), cells, "world")
      expect(hitIds(s)).toEqual(["a", "b"])
      expect(s.find?.matches.total).toBe(2)
      expect(s.find?.index).toBe(0)
      expect(s.focusedCellId).toBe("a")
      expect(currentMatch(s)?.cellId).toBe("a")
    })

    it("keeps the prior focus when a query has no matches", () => {
      const focused = {
        focusedCellId: "c",
        find: { query: "", matches: findInCells([], ""), index: 0 },
      }
      const s = setFindQuery(focused, cells, "zzz")
      expect(s.find?.matches.total).toBe(0)
      expect(s.focusedCellId).toBe("c")
      expect(currentMatch(s)).toBeNull()
    })

    it("setFindQuery is a no-op when find is closed", () => {
      expect(setFindQuery(INITIAL_CURSOR, cells, "world")).toBe(INITIAL_CURSOR)
    })

    it("closeFind keeps the cursor on the last match", () => {
      const s = closeFind(setFindQuery(openFind(INITIAL_CURSOR), cells, "world"))
      expect(s.find).toBeNull()
      expect(s.focusedCellId).toBe("a")
    })

    it("closeFind is a no-op when already closed", () => {
      expect(closeFind(INITIAL_CURSOR)).toBe(INITIAL_CURSOR)
    })
  })

  describe("match navigation", () => {
    const opened = setFindQuery(openFind(INITIAL_CURSOR), cells, "world")

    it("next advances and wraps", () => {
      const one = nextMatch(opened)
      expect(one.find?.index).toBe(1)
      expect(one.focusedCellId).toBe("b")
      const wrap = nextMatch(one)
      expect(wrap.find?.index).toBe(0)
      expect(wrap.focusedCellId).toBe("a")
    })

    it("prev wraps backwards", () => {
      const back = prevMatch(opened)
      expect(back.find?.index).toBe(1)
      expect(back.focusedCellId).toBe("b")
    })

    it("stepping with no hits is a no-op", () => {
      const empty = setFindQuery(openFind(INITIAL_CURSOR), cells, "zzz")
      expect(nextMatch(empty)).toBe(empty)
      expect(prevMatch(empty)).toBe(empty)
    })

    it("stepping with find closed is a no-op", () => {
      expect(nextMatch(INITIAL_CURSOR)).toBe(INITIAL_CURSOR)
    })
  })

  describe("large match sets", () => {
    const big = Array.from({ length: 3 }, (_, i): Cell => ({
      id: `t${i}`,
      kind: "assistant",
      raw: "hit\n".repeat(1024),
    }))

    it("counts every hit and steps across cell boundaries in both directions", () => {
      const s = setFindQuery(openFind(INITIAL_CURSOR), big, "hit")
      expect(s.find?.matches.total).toBe(3 * 1024)
      const last = prevMatch(s)
      expect(last.find?.index).toBe(3 * 1024 - 1)
      expect(last.focusedCellId).toBe("t2")
      expect(currentMatch(last)).toMatchObject({ cellId: "t2", lineIndex: 1023 })
      const atEdge = { ...s, find: { ...s.find!, index: 1023 } }
      const crossed = nextMatch(atEdge)
      expect(crossed.focusedCellId).toBe("t1")
      expect(currentMatch(crossed)).toMatchObject({ cellId: "t1", lineIndex: 0 })
      expect(currentMatch(crossed)).toBe(currentMatch(crossed))
    })

    it("keeps the selected hit through a refresh that adds hits in front of it", () => {
      const s = setFindQuery(openFind(INITIAL_CURSOR), big, "hit")
      const selected = { ...s, find: { ...s.find!, index: 2000 } }
      const hit = currentMatch(selected)!
      const grown = refreshFind(selected, [{ id: "new", kind: "user", text: "hit\nhit" }, ...big])
      expect(grown.find?.index).toBe(2002)
      expect(currentMatch(grown)).toEqual(hit)
    })
  })

  describe("refreshFind", () => {
    const open = (query: string, over: Cell[] = cells) =>
      setFindQuery(openFind(INITIAL_CURSOR), over, query)

    it("adds hits from cells that land while the query is open", () => {
      const s = open("planet")
      expect(s.find?.matches.total).toBe(0)
      const next = refreshFind(s, [...cells, { id: "d", kind: "assistant", raw: "a planet" }])
      expect(hitIds(next)).toEqual(["d"])
      expect(next.focusedCellId).toBe("d")
    })

    it("keeps the selected hit selected when earlier hits change", () => {
      const s = nextMatch(open("world")) // second hit, in "b"
      expect(currentMatch(s)?.cellId).toBe("b")
      const grown = refreshFind(s, [{ id: "z", kind: "user", text: "world first" }, ...cells])
      expect(currentMatch(grown)?.cellId).toBe("b")
      expect(grown.find?.index).toBe(2)
      const dropped = refreshFind(s, cells.slice(1))
      expect(currentMatch(dropped)?.cellId).toBe("b")
      expect(dropped.find?.index).toBe(0)
    })

    it("falls back to the hit at the same index when the selected one is cut away", () => {
      const s = nextMatch(open("world"))
      const cut = refreshFind(s, cells.slice(0, 1))
      expect(hitIds(cut)).toEqual(["a"])
      expect(cut.find?.index).toBe(0)
      expect(cut.focusedCellId).toBe("a")
    })

    it("returns the same state when nothing changed, or find is closed or empty", () => {
      const s = open("world")
      expect(refreshFind(s, [...cells])).toBe(s)
      expect(refreshFind(INITIAL_CURSOR, cells)).toBe(INITIAL_CURSOR)
      const empty = openFind(INITIAL_CURSOR)
      expect(refreshFind(empty, cells)).toBe(empty)
    })
  })

  describe("moveCursor", () => {
    it("enters from the bottom on up, top on down", () => {
      expect(moveCursor(INITIAL_CURSOR, cells, "up").focusedCellId).toBe("c")
      expect(moveCursor(INITIAL_CURSOR, cells, "down").focusedCellId).toBe("a")
    })

    it("steps to the adjacent cell and clamps at the ends", () => {
      const onB = { focusedCellId: "b", find: null }
      expect(moveCursor(onB, cells, "up").focusedCellId).toBe("a")
      expect(moveCursor(onB, cells, "down").focusedCellId).toBe("c")
      const onA = { focusedCellId: "a", find: null }
      expect(moveCursor(onA, cells, "up").focusedCellId).toBe("a")
      const onC = { focusedCellId: "c", find: null }
      expect(moveCursor(onC, cells, "down").focusedCellId).toBe("c")
    })

    it("is a no-op with no cells", () => {
      expect(moveCursor(INITIAL_CURSOR, [], "up")).toBe(INITIAL_CURSOR)
    })
  })

  describe("focus helpers", () => {
    it("focusedCell resolves the cell or null", () => {
      expect(focusedCell(cells, { focusedCellId: "b", find: null })?.kind).toBe("assistant")
      expect(focusedCell(cells, INITIAL_CURSOR)).toBeNull()
      expect(focusedCell(cells, { focusedCellId: "missing", find: null })).toBeNull()
    })

    it("clearFocus resets to the initial state", () => {
      expect(clearFocus({ focusedCellId: "b", find: null })).toEqual(INITIAL_CURSOR)
      expect(clearFocus(INITIAL_CURSOR)).toBe(INITIAL_CURSOR)
    })
  })
})
