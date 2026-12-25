/**
 * The question behind `ctx.endpoints.request` (ADR-0279): the plugin asks for
 * an endpoint, and the Host's own dialog lets the user add one or not.
 *
 * One question is open at a time. A window without the dialog cannot ask.
 */

import { nanoid } from "nanoid"
import { create } from "zustand"

export interface EndpointRequest {
  id: string
  pluginId: string
  declarationId: string
}

export const useEndpointRequestStore = create<{ queue: EndpointRequest[] }>(() => ({ queue: [] }))

const answers = new Map<string, (endpointId: string | null) => void>()
let hosts = 0

export function canRequestEndpoint(): boolean {
  return hosts > 0
}

/** The dialog is mounted. Returns what to call when it goes. */
export function mountEndpointRequestHost(): () => void {
  hosts += 1
  return () => {
    hosts -= 1
    if (hosts === 0) declineEndpointRequests()
  }
}

/** The id of the endpoint that the user added, or `null`. */
export function requestEndpoint(pluginId: string, declarationId: string): Promise<string | null> {
  if (hosts === 0) return Promise.resolve(null)
  const request = { id: nanoid(), pluginId, declarationId }
  return new Promise((resolve) => {
    answers.set(request.id, resolve)
    useEndpointRequestStore.setState(({ queue }) => ({ queue: [...queue, request] }))
  })
}

export function answerEndpointRequest(id: string, endpointId: string | null): void {
  const answer = answers.get(id)
  answers.delete(id)
  useEndpointRequestStore.setState(({ queue }) => ({
    queue: queue.filter((request) => request.id !== id),
  }))
  answer?.(endpointId)
}

/** Decline what is open: for one plugin that stops, or for all when the account goes. */
export function declineEndpointRequests(pluginId?: string): void {
  for (const request of useEndpointRequestStore.getState().queue) {
    if (pluginId === undefined || request.pluginId === pluginId) {
      answerEndpointRequest(request.id, null)
    }
  }
}
