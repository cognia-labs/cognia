/**
 * The cables of the account board, as geometry.
 *
 * Each token hangs on the account by a cable of its own and feeds its
 * consumers through its outlet. Side by side the cables swing across; on a
 * narrow board they run down, one next to the other, so a broken one never
 * covers a working one.
 */

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

export type LaneState = "ok" | "refused" | "waiting" | "checking" | "off"

export interface LaneBoxes {
  id: string
  state: LaneState
  token: Box
  uses: { id: string; box: Box }[]
}

export interface Wire {
  key: string
  laneId: string
  /** `in` runs from the account to a token, `out` from a token to a consumer. */
  part: "in" | "out"
  look: "live" | "cut" | "idle" | "waiting"
  d: string
  /** Where a refused token's cable is cut. */
  cutAt?: { x: number; y: number }
}

/** Boards narrower than this stack the account, its tokens and their consumers. */
export const STACK_BELOW = 720
/** How far below its top edge a token card has its sockets. */
export const SOCKET_Y = 31
const CUT = 30
const n = (value: number) => Math.round(value * 10) / 10

function swing(x0: number, y0: number, x1: number, y1: number): string {
  const middle = (x0 + x1) / 2
  return `M${n(x0)} ${n(y0)}C${n(middle)} ${n(y0)} ${n(middle)} ${n(y1)} ${n(x1)} ${n(y1)}`
}

/** The same curve with its middle taken out, as two curves. */
function cutSwing(x0: number, y0: number, x1: number, y1: number): string {
  const middle = (x0 + x1) / 2
  const points = [
    [x0, y0],
    [middle, y0],
    [middle, y1],
    [x1, y1],
  ]
  // The curve moves this fast around its middle, so this much of it is the gap.
  const speed = Math.hypot(0.75 * (x1 - x0), 1.5 * (y1 - y0))
  const half = Math.min(0.4, CUT / 2 / Math.max(speed, 1))
  const mix = (a: number[], b: number[], t: number) =>
    a.map((value, i) => value + (b[i] - value) * t)
  const part = (from: number[][], t: number, keep: "start" | "end") => {
    const [a, b, c] = [0, 1, 2].map((i) => mix(from[i], from[i + 1], t))
    const [d, e] = [mix(a, b, t), mix(b, c, t)]
    const at = mix(d, e, t)
    return keep === "start" ? [from[0], a, d, at] : [at, e, c, from[3]]
  }
  const draw = (curve: number[][]) =>
    `M${curve[0].map(n).join(" ")}C${curve
      .slice(1)
      .map((point) => point.map(n).join(" "))
      .join(" ")}`
  return draw(part(points, 0.5 - half, "start")) + draw(part(points, 0.5 + half, "end"))
}

/** Down, then right around a corner. */
function drop(x: number, y0: number, x1: number, y1: number, radius: number): string {
  const r = Math.max(0, Math.min(radius, y1 - y0, x1 - x))
  return `M${n(x)} ${n(y0)}V${n(y1 - r)}Q${n(x)} ${n(y1)} ${n(x + r)} ${n(y1)}H${n(x1)}`
}

const LOOK = {
  ok: "live",
  refused: "cut",
  waiting: "waiting",
  checking: "waiting",
  off: "idle",
} as const

export function routeWires(account: Box, lanes: readonly LaneBoxes[], stacked: boolean): Wire[] {
  const centre = { x: account.x + account.width / 2, y: account.y + account.height / 2 }
  const wires: Wire[] = []
  lanes.forEach(({ id, state, token, uses }, index) => {
    const socket = { x: token.x - 4, y: token.y + SOCKET_Y }
    const refused = state === "refused"
    const base = { key: `in ${id}`, laneId: id, part: "in" as const, look: LOOK[state] }
    if (stacked) {
      const x = centre.x + ((lanes.length - 1) / 2 - index) * 8
      const top = account.y + account.height + 8
      const cutY = (top + socket.y) / 2
      wires.push({
        ...base,
        d: refused
          ? `M${n(x)} ${n(top)}V${n(cutY - CUT / 2)}${drop(x, cutY + CUT / 2, socket.x, socket.y, 12)}`
          : drop(x, top, socket.x, socket.y, 12),
        ...(refused ? { cutAt: { x: n(x), y: n(cutY) } } : {}),
      })
    } else {
      const x0 = account.x + account.width + 10
      wires.push({
        ...base,
        d: (refused ? cutSwing : swing)(x0, centre.y, socket.x, socket.y),
        ...(refused
          ? { cutAt: { x: n((x0 + socket.x) / 2), y: n((centre.y + socket.y) / 2) } }
          : {}),
      })
    }
    for (const use of uses) {
      const end = { x: use.box.x - 3, y: use.box.y + use.box.height / 2 }
      wires.push({
        key: `out ${id} ${use.id}`,
        laneId: id,
        part: "out",
        look: refused ? "idle" : LOOK[state],
        d: stacked
          ? drop(token.x + 18, token.y + token.height + 6, end.x, end.y, 8)
          : swing(token.x + token.width + 4, token.y + SOCKET_Y, end.x, end.y),
      })
    }
  })
  return wires
}
