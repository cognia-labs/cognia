/**
 * Asking the person at this device to have it approved on its Host.
 *
 * A Host mints an admin lease for the requested operation on its owner's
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

function presenter() {
  return listeners.values().next().value
}

function notify(): void {
  presenter()?.(pending[0]?.question ?? null)
}

function cancelPending(): void {
  for (const entry of [...pending]) entry.settle("cancel")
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
    const entry: Pending = { question: { ...question }, settle }
    pending.push(entry)
    signal?.addEventListener("abort", cancel, { once: true })
    notify()
  })
}

export async function authorizeWithHostPrompt(
  scope: { authorize(): Promise<void> },
  checkTarget: () => void,
  signal?: AbortSignal
): Promise<boolean> {
  for (;;) {
    checkTarget()
    try {
      await scope.authorize()
      return true
    } catch (error) {
      const { HostConsentRequiredError } = await import("@/lib/tauri/admin-lease")
      checkTarget()
      if (!(error instanceof HostConsentRequiredError) || !canAskForHostApproval()) throw error
      if ((await askForHostApproval({ code: error.consentCode }, signal)) === "cancel") return false
    }
  }
}

/** Answer the question on screen. */
export function answerHostApproval(
  answer: HostApprovalAnswer,
  question = pending[0]?.question
): void {
  const current = pending[0]
  if (current && current.question === question) current.settle(answer)
}

export function subscribeHostApproval(listener: Listener): () => void {
  listeners.add(listener)
  listener(presenter() === listener ? (pending[0]?.question ?? null) : null)
  return () => {
    const presenting = presenter() === listener
    listeners.delete(listener)
    if (!listeners.size) cancelPending()
    else if (presenting) notify()
  }
}

/** @internal */
export function __resetHostApprovalForTests(): void {
  cancelPending()
  listeners.clear()
}
