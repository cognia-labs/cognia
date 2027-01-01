/**
 * What a reader waits for when a conversation opens at a message, and which
 * long tasks stood in the way of each. Used by the chat render benchmark
 * (`tests/e2e/mobile/chat-render-perf.spec.ts`).
 */

export type OpeningPhase = "targetVisible" | "bodySettled" | "inputReady" | "highlightDone"

/** When each phase was reached, in milliseconds since the navigation began. */
export type OpeningMarks = Record<OpeningPhase, number | null> & {
  target: string
  /** Whether code is on screen; without any, `highlightDone` stays `null`. */
  hasCode: boolean
  /** Every phase was reached and nothing has moved since. */
  done: boolean
}

export interface OpeningWatch {
  /** Selector of the transcript's scroll container. */
  log: string
  /** Selector that matches the message box once it takes input. */
  input: string
  /** Selectors of a code block, and of code whose highlighting has not landed. */
  code: string
  plainCode: string
  /** How long the rows on screen must hold still to count as settled. */
  quietMs: number
}

declare global {
  interface Window {
    __chatPerfOpening?: OpeningMarks
  }
}

/**
 * Watch the page open the message its URL names, once a frame, into
 * `window.__chatPerfOpening`. Runs as a Playwright init script, which ships
 * this function's source alone: it may use nothing from the module around it.
 *
 * A mark moves when its state is lost again, so it reads as "from here on":
 * a target the list scrolled past and came back to was not visible before.
 */
export function watchOpening({ log, input, code, plainCode, quietMs }: OpeningWatch): void {
  const target = new URLSearchParams(location.search).get("message")
  if (!target) return
  const marks: OpeningMarks = {
    target,
    targetVisible: null,
    bodySettled: null,
    inputReady: null,
    highlightDone: null,
    hasCode: false,
    done: false,
  }
  window.__chatPerfOpening = marks
  let layout = ""
  const look = () => {
    const now = performance.now()
    const list = document.querySelector<HTMLElement>(log)
    const view = list?.getBoundingClientRect()
    const shown: HTMLElement[] = []
    const places: string[] = []
    for (const row of list?.querySelectorAll<HTMLElement>("[data-msg-id]") ?? []) {
      const { top, bottom } = row.getBoundingClientRect()
      if (!view || bottom <= view.top || top >= view.bottom) continue
      shown.push(row)
      places.push(`${row.dataset.msgId}:${Math.round(top)}:${Math.round(bottom)}`)
    }
    const visible = shown.some((row) => row.dataset.msgId === target && row.textContent?.trim())
    const ready = list !== null && document.querySelector(input) !== null
    marks.targetVisible = visible ? (marks.targetVisible ?? now) : null
    marks.inputReady = ready ? (marks.inputReady ?? now) : null

    const nextLayout = visible ? places.join("|") : ""
    if (nextLayout !== layout || !visible) {
      layout = nextLayout
      marks.bodySettled = visible ? now : null
    }
    const plain = shown.some((row) => row.querySelector(plainCode))
    marks.hasCode = shown.some((row) => row.querySelector(code))
    marks.highlightDone = marks.hasCode && !plain ? (marks.highlightDone ?? now) : null

    marks.done =
      visible &&
      ready &&
      !plain &&
      now - Math.max(marks.bodySettled ?? now, marks.highlightDone ?? 0) >= quietMs
    if (!marks.done) requestAnimationFrame(look)
  }
  requestAnimationFrame(look)
}

export interface LongTask {
  startMs: number
  durationMs: number
}

export interface PhaseTasks {
  phase: OpeningPhase | "after"
  /** `null` for the time after the last phase. */
  atMs: number | null
  tasks: LongTask[]
}

/**
 * The reached phases in the order they came, each with the long tasks that
 * began since the one before, and what began after the last. Every task is in
 * exactly one of them.
 */
export function longTasksByPhase(marks: OpeningMarks, tasks: readonly LongTask[]): PhaseTasks[] {
  const phases: PhaseTasks[] = (
    ["targetVisible", "bodySettled", "inputReady", "highlightDone"] as const
  )
    .flatMap((phase) => {
      const atMs = marks[phase]
      return atMs === null ? [] : [{ phase, atMs, tasks: [] as LongTask[] }]
    })
    .sort((a, b) => a.atMs - b.atMs)
  phases.push({ phase: "after", atMs: null, tasks: [] })
  for (const task of tasks) {
    phases.find(({ atMs }) => atMs === null || task.startMs < atMs)!.tasks.push(task)
  }
  return phases
}
