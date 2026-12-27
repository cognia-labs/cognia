/**
 * The question before a persistent process starts (ADR-0277).
 *
 * It shows what the generic permission prompt cannot: the command, the
 * directory, the ports and what the program is given. One question is open at a
 * time, and the others wait their turn. Nobody answering is a no.
 */

import { nanoid } from "nanoid"
import { create } from "zustand"

export interface ProcessApprovalPort {
  name: string
  /** The number, when the declaration names one. */
  number?: number
  /** No other number will do. */
  fixed: boolean
}

export interface ProcessApprovalQuestion {
  pluginId: string
  declarationId: string
  label: string
  /** The program and its arguments, with `<name>` for an assigned port. */
  command: string
  /** Where it starts. */
  directory: string
  scope: "workspace" | "app"
  key?: string
  ports: ProcessApprovalPort[]
  /** Names of Host variables that the program gets to see. */
  passEnv: string[]
  exposure: "loopback" | "network"
  /** The plugin writes to the program while it runs. */
  opensInput: boolean
  /**
   * The answer is kept for this declaration and place. False when the user
   * decided to be asked each time.
   */
  remembers: boolean
  /** Asked again only because of the exposure. The start itself was agreed to. */
  onlyExposure: boolean
}

export interface ProcessApprovalRequest extends ProcessApprovalQuestion {
  id: string
}

/**
 * Long enough to read a command. A tool call of a Python plugin has 120 seconds,
 * and its process is ended when they run out, so the answer has to come earlier.
 */
export const PROCESS_APPROVAL_TIMEOUT_MS = 90_000

interface ApprovalState {
  /** The first one is on screen. */
  queue: ProcessApprovalRequest[]
}

export const useProcessApprovalStore = create<ApprovalState>(() => ({ queue: [] }))

const answers = new Map<string, (allowed: boolean) => void>()
let hosts = 0
let timer: { id: string; handle: ReturnType<typeof setTimeout> } | undefined

/** The time counts from when the question is on screen, not from when it was asked. */
function watchFirst(): void {
  const first = useProcessApprovalStore.getState().queue[0]
  if (timer?.id === first?.id) return
  if (timer) clearTimeout(timer.handle)
  timer = first && {
    id: first.id,
    handle: setTimeout(() => answerProcessApproval(first.id, false), PROCESS_APPROVAL_TIMEOUT_MS),
  }
}

/** The dialog is mounted. Returns what to call when it goes. */
export function mountProcessApprovalHost(): () => void {
  hosts += 1
  return () => {
    hosts -= 1
    if (hosts === 0) declineProcessApprovals()
  }
}

export function requestProcessApproval(question: ProcessApprovalQuestion): Promise<boolean> {
  // Nobody can answer in a runtime without the dialog.
  if (hosts === 0) return Promise.resolve(false)
  const request = { ...question, id: nanoid() }
  return new Promise((resolve) => {
    answers.set(request.id, resolve)
    useProcessApprovalStore.setState(({ queue }) => ({ queue: [...queue, request] }))
    watchFirst()
  })
}

export function answerProcessApproval(id: string, allowed: boolean): void {
  const answer = answers.get(id)
  answers.delete(id)
  useProcessApprovalStore.setState(({ queue }) => ({
    queue: queue.filter((request) => request.id !== id),
  }))
  watchFirst()
  answer?.(allowed)
}

/** Decline what is open: for one plugin that stops, or for all when the account goes. */
export function declineProcessApprovals(pluginId?: string): void {
  for (const request of useProcessApprovalStore.getState().queue) {
    if (pluginId === undefined || request.pluginId === pluginId) {
      answerProcessApproval(request.id, false)
    }
  }
}
