import { measureRange } from "./perf-marker"

/**
 * How long switching to a thread takes (ADR-0268 §14, perf audit UI03).
 *
 * A switch starts when the chat store focuses a session. Two kinds:
 *
 * - `first-open`: the session had no slice yet, so its history is read from
 *   Dexie. A long one paints its newest rows first (`tail`), then the full
 *   read replaces them (`full`). A short one only paints `full`.
 * - `reopen`: the slice is still in memory and paints on the next frame
 *   (`visible`); the full read that re-validates it follows (`full`).
 *
 * Each instant is taken on the animation frame after the rows were handed to
 * the store, the first moment they can be seen. A newer switch replaces an
 * older one that has not finished; a document that went hidden records
 * nothing for the frames it never painted.
 */
export type ChatSwitchKind = "first-open" | "reopen"

export const CHAT_SWITCH_MEASURES = {
  firstOpenTail: "chat:switch:first-open:tail",
  firstOpenFull: "chat:switch:first-open:full",
  reopenVisible: "chat:switch:reopen:visible",
  reopenFull: "chat:switch:reopen:full",
} as const

interface ChatSwitchDependencies {
  now: () => number
  measure: (name: string, startTime: number, endTime: number) => void
  requestFrame: ((callback: () => void) => void) | null
  isHidden: () => boolean
}

interface ActiveSwitch {
  sessionId: string
  kind: ChatSwitchKind
  startedAt: number
  tailWritten: boolean
}

const DEFAULT_DEPENDENCIES: ChatSwitchDependencies = {
  now: () => (typeof performance === "undefined" ? 0 : performance.now()),
  measure: (name, startTime, endTime) => measureRange(name, startTime, endTime),
  requestFrame:
    typeof requestAnimationFrame === "function"
      ? (callback) => {
          requestAnimationFrame(() => callback())
        }
      : null,
  isHidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
}

export class ChatSwitchRecorder {
  private active: ActiveSwitch | null = null

  constructor(private readonly dependencies: ChatSwitchDependencies = DEFAULT_DEPENDENCIES) {}

  /** The store focused `sessionId`; `kind` says whether its slice was already in memory. */
  begin(sessionId: string, kind: ChatSwitchKind): void {
    if (!sessionId) return
    const current = { sessionId, kind, startedAt: this.dependencies.now(), tailWritten: false }
    this.active = current
    if (kind === "reopen") {
      this.onNextFrame(current, () => {
        this.write(current, CHAT_SWITCH_MEASURES.reopenVisible)
      })
    }
  }

  /** A first open painted its newest rows ahead of the full history. */
  markTail(sessionId: string): void {
    const current = this.active
    if (!current || current.sessionId !== sessionId || current.kind !== "first-open") return
    if (current.tailWritten) return
    current.tailWritten = true
    this.onNextFrame(current, () => {
      this.write(current, CHAT_SWITCH_MEASURES.firstOpenTail)
    })
  }

  /** The full history read was handed to the store; the switch is over. */
  markFull(sessionId: string): void {
    const current = this.active
    if (!current || current.sessionId !== sessionId) return
    this.onNextFrame(current, () => {
      this.write(
        current,
        current.kind === "first-open"
          ? CHAT_SWITCH_MEASURES.firstOpenFull
          : CHAT_SWITCH_MEASURES.reopenFull
      )
      if (this.active === current) this.active = null
    })
  }

  private onNextFrame(current: ActiveSwitch, write: () => void): void {
    const { requestFrame } = this.dependencies
    if (!requestFrame) {
      write()
      return
    }
    requestFrame(() => {
      if (this.active !== current || this.dependencies.isHidden()) return
      write()
    })
  }

  private write(current: ActiveSwitch, name: string): void {
    const endTime = Math.max(current.startedAt, this.dependencies.now())
    this.dependencies.measure(name, current.startedAt, endTime)
  }
}

export const chatSwitchPerformance = new ChatSwitchRecorder()
