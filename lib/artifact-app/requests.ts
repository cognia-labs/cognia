/**
 * Requests that need a person to answer, raised where no UI lives (a port
 * call, an agent tool) and answered by the dialogs `artifact-app`'s
 * main-window effect mounts (ADR-0261 §2, §7).
 *
 * - A publish request opens the publish confirmation for one Artifact.
 * - An agent deletion request asks whether the agent may delete an installed
 *   Artifact, which means uninstalling its app. With no dialog host mounted
 *   (a headless host, or before the window booted) the answer is `keep`: an
 *   installed app is never removed without a person saying so.
 */

export type AgentDeletionAnswer = "uninstall" | "keep"

export interface AgentDeletionRequest {
  requestId: string
  artifactId: string
  displayName: string
}

interface PendingDeletion extends AgentDeletionRequest {
  resolve(answer: AgentDeletionAnswer): void
}

let publishRequest: { artifactId: string; requestId: string } | null = null
let deletions: PendingDeletion[] = []
let hosts = 0
let counter = 0
const listeners = new Set<() => void>()

function notify(): void {
  for (const listener of [...listeners]) listener()
}

function nextId(): string {
  counter += 1
  return `artifact-app-request-${counter}`
}

export function subscribeArtifactAppRequests(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** A dialog host is listening. Returns its unmount. */
export function mountArtifactAppRequestHost(): () => void {
  hosts += 1
  return () => {
    hosts -= 1
    if (hosts > 0) return
    // Nobody can answer any more: keep every app.
    for (const pending of deletions.splice(0)) pending.resolve("keep")
    publishRequest = null
    notify()
  }
}

export function requestPublishDialog(artifactId: string): void {
  publishRequest = { artifactId, requestId: nextId() }
  notify()
}

export function readPublishRequest(): { artifactId: string; requestId: string } | null {
  return publishRequest
}

export function clearPublishRequest(requestId: string): void {
  if (publishRequest?.requestId !== requestId) return
  publishRequest = null
  notify()
}

/** Ask the person; resolves `keep` at once when no host can ask. */
export function askAgentDeletion(
  artifactId: string,
  displayName: string
): Promise<AgentDeletionAnswer> {
  if (hosts === 0) return Promise.resolve("keep")
  return new Promise((resolve) => {
    deletions = [...deletions, { requestId: nextId(), artifactId, displayName, resolve }]
    notify()
  })
}

/** The deletion questions waiting for an answer, oldest first. */
export function readAgentDeletionRequests(): readonly AgentDeletionRequest[] {
  return deletions
}

export function answerAgentDeletion(requestId: string, answer: AgentDeletionAnswer): void {
  const pending = deletions.find((item) => item.requestId === requestId)
  if (!pending) return
  deletions = deletions.filter((item) => item !== pending)
  pending.resolve(answer)
  notify()
}

/** For tests. */
export function resetArtifactAppRequestsForTests(): void {
  for (const pending of deletions.splice(0)) pending.resolve("keep")
  publishRequest = null
  hosts = 0
  listeners.clear()
}
