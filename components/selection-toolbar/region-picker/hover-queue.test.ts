import type { CssPoint, RegionPickerHoverReply } from "@/lib/tauri/region-picker"

import { HoverQueue } from "./hover-queue"

interface Deferred {
  seq: number
  point: CssPoint
  resolve: (reply: RegionPickerHoverReply) => void
  reject: (error: unknown) => void
}

function harness(intervalMs = 33) {
  let clock = 0
  const sent: Deferred[] = []
  const timers: Array<{ at: number; fn: () => void; handle: number }> = []
  let nextHandle = 1
  const onAnswer = jest.fn()
  const queue = new HoverQueue({
    intervalMs,
    now: () => clock,
    setTimer: (fn, ms) => {
      const handle = nextHandle++
      timers.push({ at: clock + ms, fn, handle })
      return handle
    },
    clearTimer: (handle) => {
      const index = timers.findIndex((timer) => timer.handle === handle)
      if (index >= 0) timers.splice(index, 1)
    },
    send: (seq, point) =>
      new Promise((resolve, reject) => {
        sent.push({ seq, point, resolve, reject })
      }),
    onAnswer,
  })
  const advance = (ms: number) => {
    clock += ms
    for (const timer of [...timers].sort((a, b) => a.at - b.at)) {
      if (timer.at <= clock) {
        timers.splice(timers.indexOf(timer), 1)
        timer.fn()
      }
    }
  }
  return { queue, sent, onAnswer, advance, timers }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function element(seq: number): RegionPickerHoverReply {
  return {
    kind: "element",
    seq,
    displayGeneration: 1,
    rect: { x: 0, y: 0, width: 1, height: 1 },
    role: null,
    name: null,
    appName: null,
  }
}

describe("HoverQueue", () => {
  it("keeps one query in flight and only the newest point waiting", async () => {
    const { queue, sent, advance } = harness()
    queue.push({ x: 1, y: 1 })
    queue.push({ x: 2, y: 2 })
    queue.push({ x: 3, y: 3 })
    expect(sent.map((query) => query.point)).toEqual([{ x: 1, y: 1 }])

    advance(40)
    sent[0]!.resolve(element(sent[0]!.seq))
    await flush()
    expect(sent.map((query) => query.point)).toEqual([
      { x: 1, y: 1 },
      { x: 3, y: 3 },
    ])
  })

  it("applies only the answer to the newest point", async () => {
    const { queue, sent, onAnswer, advance } = harness()
    queue.push({ x: 1, y: 1 })
    queue.push({ x: 2, y: 2 })
    sent[0]!.resolve(element(sent[0]!.seq))
    await flush()
    expect(onAnswer).not.toHaveBeenCalled()

    advance(40)
    await flush()
    sent[1]!.resolve(element(sent[1]!.seq))
    await flush()
    expect(onAnswer).toHaveBeenCalledTimes(1)
    expect(onAnswer).toHaveBeenCalledWith(element(sent[1]!.seq), { x: 2, y: 2 })
  })

  it("never sends faster than its interval", async () => {
    const { queue, sent, advance, timers } = harness(33)
    queue.push({ x: 1, y: 1 })
    sent[0]!.resolve(element(sent[0]!.seq))
    await flush()
    queue.push({ x: 2, y: 2 })
    expect(sent).toHaveLength(1)
    expect(timers).toHaveLength(1)
    advance(32)
    expect(sent).toHaveLength(1)
    advance(1)
    expect(sent).toHaveLength(2)
  })

  it("drops superseded and stale answers and survives a failed query", async () => {
    const { queue, sent, onAnswer, advance } = harness()
    queue.push({ x: 1, y: 1 })
    sent[0]!.resolve({ kind: "superseded", seq: sent[0]!.seq })
    await flush()
    advance(40)
    queue.push({ x: 2, y: 2 })
    sent[1]!.resolve({ kind: "stale", seq: sent[1]!.seq })
    await flush()
    advance(40)
    queue.push({ x: 3, y: 3 })
    sent[2]!.reject({ code: "forbidden" })
    await flush()
    expect(onAnswer).not.toHaveBeenCalled()

    advance(40)
    queue.push({ x: 4, y: 4 })
    sent[3]!.resolve({ kind: "none", seq: sent[3]!.seq, displayGeneration: 1 })
    await flush()
    expect(onAnswer).toHaveBeenCalledWith(
      { kind: "none", seq: sent[3]!.seq, displayGeneration: 1 },
      { x: 4, y: 4 }
    )
  })

  it("forgets everything on reset and goes quiet once disposed", async () => {
    const { queue, sent, onAnswer, advance } = harness()
    queue.push({ x: 1, y: 1 })
    queue.push({ x: 2, y: 2 })
    queue.reset()
    sent[0]!.resolve(element(sent[0]!.seq))
    await flush()
    // The waiting point was dropped with the reset, and the late answer too.
    expect(sent).toHaveLength(1)
    expect(onAnswer).not.toHaveBeenCalled()

    advance(40)
    queue.dispose()
    queue.push({ x: 3, y: 3 })
    expect(sent).toHaveLength(1)
  })
})
