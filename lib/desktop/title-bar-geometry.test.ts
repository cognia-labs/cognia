import {
  computeTitleBarGeometry,
  TITLE_BAR_MIN_CENTRE_RATIO,
  type TitleBarGeometryInput,
} from "./title-bar-geometry"

const base: TitleBarGeometryInput = {
  barPx: 1600,
  paddingLeftPx: 8,
  leftChromePx: 32,
  rightChromePx: 200,
  sidebarSide: "left",
  railPx: 56,
  sidebarPx: 280,
  dockPx: 0,
  projectedStart: false,
  projectedEnd: false,
}

test("reserves nothing while no column header projects", () => {
  expect(computeTitleBarGeometry({ ...base, dockPx: 400 })).toEqual({
    startOutletPx: 0,
    endOutletPx: 0,
    centrePx: 1600 - 8 - 32 - 200,
  })
})

test("sizes the start outlet to rail + sidebar, less the chrome already over them", () => {
  const { startOutletPx } = computeTitleBarGeometry({ ...base, projectedStart: true })
  expect(startOutletPx).toBe(56 + 280 - 8 - 32)
})

test("sizes the end outlet to the dock, less the trailing chrome", () => {
  const { endOutletPx } = computeTitleBarGeometry({ ...base, dockPx: 480, projectedEnd: true })
  expect(endOutletPx).toBe(480 - 200)
})

test("never goes negative when the chrome is wider than the column", () => {
  const { startOutletPx, endOutletPx } = computeTitleBarGeometry({
    ...base,
    railPx: 0,
    sidebarPx: 20,
    dockPx: 50,
    projectedStart: true,
    projectedEnd: true,
  })
  expect(startOutletPx).toBe(0)
  expect(endOutletPx).toBe(0)
})

test("with the sidebar on the right the end outlet spans rail and sidebar", () => {
  const { endOutletPx } = computeTitleBarGeometry({
    ...base,
    sidebarSide: "right",
    dockPx: 300,
    projectedEnd: true,
  })
  expect(endOutletPx).toBe(56 + 280 + 300 - 200)
})

test("a projected start header owns the sidebar, so the end outlet does not span it", () => {
  const { endOutletPx } = computeTitleBarGeometry({
    ...base,
    sidebarSide: "right",
    dockPx: 300,
    projectedStart: true,
    projectedEnd: true,
  })
  expect(endOutletPx).toBe(56 + 300 - 200)
})

test("keeps the centre at its floor, taking the deficit from the end outlet first", () => {
  const input = { ...base, barPx: 1200, dockPx: 900, projectedEnd: true }
  const { endOutletPx } = computeTitleBarGeometry(input)
  const centre = 1200 - 8 - 32 - 200 - endOutletPx
  expect(centre).toBe(Math.round(1200 * TITLE_BAR_MIN_CENTRE_RATIO))
})

test("once the end outlet is spent, the start outlet gives up the rest", () => {
  const { startOutletPx, endOutletPx } = computeTitleBarGeometry({
    ...base,
    barPx: 1000,
    sidebarPx: 600,
    dockPx: 260,
    projectedStart: true,
    projectedEnd: true,
  })
  expect(endOutletPx).toBe(0)
  const centre = 1000 - 8 - 32 - 200 - startOutletPx
  expect(centre).toBe(500)
})

test("an unmeasured bar shaves nothing off the columns", () => {
  expect(
    computeTitleBarGeometry({ ...base, barPx: 0, dockPx: 900, projectedEnd: true }).endOutletPx
  ).toBe(700)
})

// The centre is what the menubar's fold is decided on, so it is the room there
// really is, before an outlet lends some of its column back.
test("reports the centre left beside both columns", () => {
  const { centrePx } = computeTitleBarGeometry({
    ...base,
    dockPx: 480,
    projectedStart: true,
    projectedEnd: true,
  })
  expect(centrePx).toBe(1600 - (56 + 280) - 480)
  expect(computeTitleBarGeometry({ ...base, barPx: 0 }).centrePx).toBeNull()
})

test("the branch chip follows chrome that already covers its column", () => {
  const covered = { ...base, leftChromePx: 420, projectedStart: true }
  // An empty row is not something to keep room for.
  expect(computeTitleBarGeometry(covered).startOutletPx).toBe(0)
  expect(computeTitleBarGeometry({ ...covered, startContentPx: 144 }).startOutletPx).toBe(144)
})

test("a starved centre does not squeeze the branch chip out", () => {
  const { startOutletPx } = computeTitleBarGeometry({
    ...base,
    barPx: 700,
    projectedStart: true,
    startContentPx: 144,
  })
  expect(startOutletPx).toBe(144)
})
