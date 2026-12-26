/**
 * "Other tools" of one Host, from the device the person sits at (ADR-0279).
 *
 * This desktop answers for itself in the same window. Any other Host is asked
 * over its management channel, so looking at one does not route the app to it.
 */

import { nanoid } from "nanoid"

import { withManagementChannel } from "@/lib/remote-host/management-channel"
import { issueHostAdminLease, type HostAdminLease } from "@/lib/tauri/admin-lease"
import type { Transport } from "@/lib/tauri/transport-types"

import {
  DISCOVERY_MUTATE_COMMAND,
  DISCOVERY_READ_COMMAND,
  MCP_SIGN_IN_COMMAND,
  type DiscoveryErrorCode,
  type DiscoveryMutateRequest,
  type DiscoveryMutateResults,
  type DiscoveryReadRequest,
  type DiscoveryReadResults,
  type DiscoveryRecords,
  type DiscoveryWireResult,
  type McpSignInRequest,
  type McpSignInResults,
} from "./protocol"

/** `null` is this desktop. Otherwise a ref that the management channel knows. */
export type DiscoveryHostRef = string | null

/** Adding an endpoint and signing in to it is one errand, approved once. */
const LEASE_OPERATIONS = [DISCOVERY_MUTATE_COMMAND, MCP_SIGN_IN_COMMAND]
const LEASE_TTL_SECONDS = 10 * 60
const LEASE_MARGIN_MS = 60_000

const leases = new Map<string, HostAdminLease>()

/** The account changes, or a test starts. */
export function forgetDiscoveryLeases(): void {
  leases.clear()
}

async function leaseOf(host: string, transport: Pick<Transport, "call">): Promise<string> {
  const held = leases.get(host)
  if (held && held.expiresAt - Date.now() > LEASE_MARGIN_MS) return held.token
  const lease = await issueHostAdminLease(LEASE_OPERATIONS, LEASE_TTL_SECONDS, transport)
  leases.set(host, lease)
  return lease.token
}

export class DiscoveryRequestError extends Error {
  constructor(readonly code: DiscoveryErrorCode) {
    super(`The Host answered: ${code}`)
    this.name = "DiscoveryRequestError"
  }
}

/** `unanswered`: no result came back, so the Host may have no log of it either. */
export type DiscoveryProblem = DiscoveryErrorCode | "unanswered"

export function discoveryProblemOf(error: unknown): DiscoveryProblem {
  return error instanceof DiscoveryRequestError ? error.code : "unanswered"
}

function unwrap<T>(answer: unknown): T {
  const result = answer as DiscoveryWireResult<T> | null | undefined
  if (result?.ok === true) return result.value
  throw new DiscoveryRequestError(result?.ok === false ? result.error.code : "failed")
}

async function ask<T>(
  host: DiscoveryHostRef,
  command: string,
  request: object,
  local: () => Promise<unknown>
): Promise<T> {
  if (host === null) return unwrap<T>(await local())
  return withManagementChannel(host, async ({ transport }) => {
    if (command === DISCOVERY_READ_COMMAND) {
      return unwrap<T>(await transport.call<unknown>(command, { ...request }))
    }
    // Only what a person has just asked for gets here.
    const adminLease = await leaseOf(host, transport)
    let answer: unknown
    try {
      answer = await transport.call<unknown>(command, { ...request, adminLease })
    } catch (error) {
      // The Host may have dropped the lease. The next step asks for another.
      leases.delete(host)
      throw error
    }
    return unwrap<T>(answer)
  })
}

export function readDiscovery<K extends DiscoveryReadRequest["op"]>(
  host: DiscoveryHostRef,
  request: Extract<DiscoveryReadRequest, { op: K }>
): Promise<DiscoveryReadResults[K]> {
  return ask(host, DISCOVERY_READ_COMMAND, request, async () =>
    (await import("./host-rpc")).handleDiscoveryRead(request)
  )
}

/** Only from something the person did: another Host may ask them to approve it. */
export function changeDiscovery<K extends DiscoveryMutateRequest["op"]>(
  host: DiscoveryHostRef,
  request: Extract<DiscoveryMutateRequest, { op: K }>
): Promise<DiscoveryMutateResults[K]> {
  return ask(host, DISCOVERY_MUTATE_COMMAND, request, async () =>
    (await import("./host-rpc")).handleDiscoveryMutate(request)
  )
}

/** Only from something the person did, like {@link changeDiscovery}. */
export function changeSignIn<K extends McpSignInRequest["op"]>(
  host: DiscoveryHostRef,
  request: Extract<McpSignInRequest, { op: K }>
): Promise<McpSignInResults[K]> {
  return ask(host, MCP_SIGN_IN_COMMAND, request, async () =>
    (await import("./host-rpc")).handleMcpSignIn(request)
  )
}

/** Runs a read that `signal` stops on the Host as well. */
async function cancellableRead<T>(
  host: DiscoveryHostRef,
  signal: AbortSignal | undefined,
  run: (requestId: string) => Promise<T>
): Promise<T> {
  signal?.throwIfAborted()
  const requestId = nanoid()
  const cancel = () => void readDiscovery(host, { op: "cancel", requestId }).catch(() => undefined)
  signal?.addEventListener("abort", cancel, { once: true })
  try {
    const result = await run(requestId)
    signal?.throwIfAborted()
    return result
  } finally {
    signal?.removeEventListener("abort", cancel)
  }
}

export function readDiscoveryRecordsOf(
  host: DiscoveryHostRef,
  target: { pluginId: string; endpointId: string; sourceId: string; readId: string },
  options: { locale: string; refresh?: boolean; signal?: AbortSignal }
): Promise<DiscoveryRecords> {
  return cancellableRead(host, options.signal, (requestId) =>
    readDiscovery(host, {
      op: "records",
      requestId,
      locale: options.locale,
      ...target,
      ...(options.refresh ? { refresh: true } : {}),
    })
  )
}

/** The names of the tools that know each folder, by its path as given. */
export async function readWorktreeSources(
  host: DiscoveryHostRef,
  paths: string[],
  locale: string,
  signal?: AbortSignal
): Promise<Map<string, string[]>> {
  const known = await cancellableRead(host, signal, (requestId) =>
    readDiscovery(host, { op: "worktree_sources", requestId, locale, paths })
  )
  return new Map(known.map(({ path, labels }) => [path, labels]))
}
