/**
 * Asking the person at this device to have it approved on its Host.
 *
 * A Host mints the admin lease a package change needs at once for its owner's
 * device, and otherwise waits until someone who administers it approves the
 * request by its code (ADR-0153). The change is held here meanwhile;
 * `PluginHostApprovalDialog` shows the code and answers.
 */

export interface HostApprovalQuestion {
  /** What the approver compares. Null on a Host too old to give one. */
  code: string | null
}

export type HostApprovalAnswer = "retry" | "cancel"

type Listener = (question: HostApprovalQuestion | null) => void

interface Pending {
  question: HostApprovalQuestion
  settle: (answer: HostApprovalAnswer) => void
}

const listeners = new Set<Listener>()
/** The first is on screen; the rest wait for it. */
const pending: Pending[] = []

function notify(): void {
  const question = pending[0]?.question ?? null
  for (const listener of listeners) listener(question)
}

/** Whether a dialog is mounted to show the question. */
export function canAskForHostApproval(): boolean {
  return listeners.size > 0
}

export function askForHostApproval(
  question: HostApprovalQuestion,
  signal?: AbortSignal
): Promise<HostApprovalAnswer> {
  if (signal?.aborted) return Promise.resolve("cancel")
  return new Promise((resolve) => {
    const cancel = () => settle("cancel")
    const settle = (answer: HostApprovalAnswer) => {
      const index = pending.indexOf(entry)
      if (index < 0) return
      pending.splice(index, 1)
      signal?.removeEventListener("abort", cancel)
      resolve(answer)
      notify()
    }
    const entry: Pending = { question, settle }
    pending.push(entry)
    signal?.addEventListener("abort", cancel, { once: true })
    notify()
  })
}

/** Answer the question on screen. */
export function answerHostApproval(answer: HostApprovalAnswer): void {
  pending[0]?.settle(answer)
}

export function subscribeHostApproval(listener: Listener): () => void {
  listeners.add(listener)
  listener(pending[0]?.question ?? null)
  return () => {
    listeners.delete(listener)
  }
}

/** @internal */
export function __resetHostApprovalForTests(): void {
  for (const entry of [...pending]) entry.settle("cancel")
  listeners.clear()
}
