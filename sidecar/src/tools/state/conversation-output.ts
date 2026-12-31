// What a conversation's tools leave for its later turns: the command output too
// long for an answer, and the file contents that take back a patch which stopped
// halfway.
//
// It belongs to the conversation and not to the runtime that made it. The Claude
// engine starts a runtime for every turn, and a changed directory, credential or
// provider replaces the runtime of either engine, while the answers that name
// the files stay in the conversation.

import {
  disposeSessionPartialRecoveries,
  listPartialPatchRecoveries,
} from "../builtin/core-files/apply-patch.ts"
import { ABANDONED_AFTER_MS } from "../../platform/fs/temp-dirs.ts"
import {
  createBashSpillStore,
  DEFAULT_MAX_SESSION_SPILL_BYTES,
  DEFAULT_MAX_SESSION_SPILL_FILES,
  type BashSpillStore,
} from "./bash-spill.ts"

/**
 * How long the output outlives a close. The Host closes a session when its
 * conversation ends, and with the same command before it replaces the runtime,
 * for example after the user picked another provider. Then the next message
 * comes, and it can still refer to earlier output.
 */
export const CLOSED_OUTPUT_KEPT_MS = 10 * 60 * 1000

interface ConversationOutput {
  /** One store for each runtime, oldest first. */
  stores: Set<BashSpillStore>
  /** The stores of the runtimes that still run. */
  running: Set<BashSpillStore>
  closed: boolean
  expiry?: ReturnType<typeof setTimeout>
}

const conversations = new Map<string, ConversationOutput>()

async function discard(id: string, output: ConversationOutput): Promise<void> {
  if (conversations.get(id) !== output) return
  clearTimeout(output.expiry)
  conversations.delete(id)
  disposeSessionPartialRecoveries(id)
  await Promise.all([...output.stores].map((store) => store.dispose()))
}

function discardAfter(ms: number, id: string, output: ConversationOutput): void {
  clearTimeout(output.expiry)
  output.expiry = setTimeout(() => void discard(id, output), ms)
  output.expiry.unref()
}

/** Forget empty stores, and the oldest of those that together hold more than one store may. */
function dropOldest(output: ConversationOutput): void {
  let files = 0
  let bytes = 0
  for (const store of [...output.stores].reverse()) {
    if (output.running.has(store)) continue
    const kept = store.listFiles()
    files += kept.length
    bytes += kept.reduce((sum, file) => sum + file.bytes, 0)
    if (
      kept.length > 0 &&
      files <= DEFAULT_MAX_SESSION_SPILL_FILES &&
      bytes <= DEFAULT_MAX_SESSION_SPILL_BYTES
    )
      continue
    output.stores.delete(store)
    void store.dispose()
  }
}

/** One runtime's share of the output of conversation `id`. */
export function openConversationOutput(id: string) {
  const output = conversations.get(id) ?? {
    stores: new Set(),
    running: new Set(),
    closed: false,
  }
  conversations.set(id, output)
  clearTimeout(output.expiry)
  output.closed = false
  const store = createBashSpillStore({ sessionId: id })
  output.stores.add(store)
  output.running.add(store)

  return {
    /** Writes to a store of its own, and also reads what earlier runtimes wrote. */
    spills: {
      ...store,
      ownsPath: (absPath: string) => [...output.stores].some((each) => each.ownsPath(absPath)),
    } satisfies BashSpillStore,

    /** The runtime ended. A later turn can still read the output for a day. */
    release(): void {
      if (!output.running.delete(store) || output.running.size > 0) return
      dropOldest(output)
      if (output.stores.size === 0 && listPartialPatchRecoveries(id).length === 0)
        void discard(id, output)
      else if (!output.closed) discardAfter(ABANDONED_AFTER_MS, id, output)
    },

    /** The conversation ended with this runtime. */
    async dispose(): Promise<void> {
      output.running.delete(store)
      output.stores.delete(store)
      await store.dispose()
      if (output.running.size === 0) await discard(id, output)
    },
  }
}

/** The Host closed the session, whether or not one of its runtimes still runs. */
export function closeConversationOutput(id: string): void {
  const output = conversations.get(id)
  if (!output) return
  output.closed = true
  discardAfter(CLOSED_OUTPUT_KEPT_MS, id, output)
}
