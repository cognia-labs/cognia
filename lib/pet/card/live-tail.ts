// The running turn the card draws below the timeline (plan §5, "the card opens
// while a turn streams"). The card subscribes to the broadcast
// `claude://message` frames first and buffers them, then asks the main window
// for a snapshot whose `liveTail` is the turn as the main window has reduced
// it. The buffered frames are replayed on top of that tail with
// `applySdkEvent`, the reducer the main chat and the phone share.
//
// The frames carry no sequence number, so the card cannot tell which buffered
// frames the snapshot already contains. Replay therefore keeps only frames
// whose reduction is idempotent: whole messages replace by id (`assistant`),
// tool results set their call's output (`user`), the turn's `result` sets its
// usage, a rate-limit notice replaces the previous one, and a stream's
// `message_start` / `message_delta` find their message by id. A token delta
// or a block start would be appended a second time, so a buffered one is
// dropped: the text it carried is already in the snapshot, or comes back with
// the whole `assistant` message that replaces the preview by id. Every frame
// that arrives after the snapshot is applied as it comes.

import type { UIMessage } from "ai"
import type { SDKMessage } from "@cognia/agent-config-types"
import { applySdkEvent } from "@/lib/chat/sdk-message-adapter"

const IDEMPOTENT_STREAM_EVENTS: ReadonlySet<string> = new Set([
  "message_start",
  "message_delta",
  "message_stop",
])

/** Whether applying `frame` a second time leaves the messages as once would. */
export function isReplaySafeFrame(frame: SDKMessage): boolean {
  switch (frame.type) {
    case "assistant":
    case "user":
    case "result":
    case "rate_limit_event":
      return true
    case "stream_event": {
      const inner = (frame as { event?: { type?: unknown } }).event?.type
      return typeof inner === "string" && IDEMPOTENT_STREAM_EVENTS.has(inner)
    }
    default:
      return false
  }
}

export interface LiveTailReduction {
  messages: UIMessage[]
  /** The turn's `result` arrived among the frames. */
  turnComplete: boolean
}

/** Apply frames that arrived after the snapshot, in order. */
export function applyLiveFrames(
  messages: UIMessage[],
  frames: readonly SDKMessage[]
): LiveTailReduction {
  let next = messages
  let turnComplete = false
  for (const frame of frames) {
    const reduced = applySdkEvent(next, frame)
    next = reduced.messages
    if (reduced.turnComplete) turnComplete = true
  }
  return { messages: next, turnComplete }
}

/** The snapshot's tail with the frames buffered before it replayed on top. */
export function replayBufferedFrames(
  snapshotTail: UIMessage[],
  buffered: readonly SDKMessage[]
): LiveTailReduction {
  return applyLiveFrames(snapshotTail, buffered.filter(isReplaySafeFrame))
}

/**
 * The tail of `messages` that belongs to the running turn: its last user
 * message and everything after it. What the main window puts in a snapshot.
 */
export function runningTurnTail(messages: readonly UIMessage[]): UIMessage[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === "user") return messages.slice(index)
  }
  return messages.slice()
}
