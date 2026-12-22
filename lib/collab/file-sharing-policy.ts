// The org's file-sharing policy (ADR-0222 §6.4), read from the collaboration
// plane and cached by revision.
//
// The plane is authoritative; this cache only saves a round trip per share
// dialog. It is keyed by endpoint, org and account, so switching any of them
// can never serve another tenant's policy. A held policy is dropped when it is
// known to be out of date: the change feed names a policy save, this device
// saves one, or an authorization answer carries a newer revision. The one
// reader that must follow changes made while the feed was down, the file host
// sync, asks for a fresh read every time.

import { CollabError, type CollabFileSharingPolicy, type CollabFileSharingSettings } from "./client"
import type { CurrentCollabContext } from "./runtime-client"

type PolicyContext = Pick<CurrentCollabContext, "orgId" | "localAccountId"> & {
  client: Pick<
    CurrentCollabContext["client"],
    "baseUrl" | "getFileSharingPolicy" | "putFileSharingPolicy"
  >
}

interface HeldPolicy {
  policy: CollabFileSharingPolicy
  /** When the plane last confirmed it. */
  readAt: number
}

const cache = new Map<string, HeldPolicy>()
/** Bumped when a held policy is dropped or replaced, so an older read cannot restore it. */
const epochs = new Map<string, number>()
const listeners = new Set<() => void>()

function orgKey(target: { localAccountId: string; orgId: string }): string {
  return `${target.localAccountId}\n${target.orgId}`
}

function cacheKey(context: PolicyContext): string {
  return `${context.client.baseUrl}\n${orgKey(context)}`
}

const epochOf = (context: PolicyContext) => epochs.get(orgKey(context)) ?? 0
const bumpEpoch = (target: { localAccountId: string; orgId: string }) =>
  epochs.set(orgKey(target), (epochs.get(orgKey(target)) ?? 0) + 1)

function announce(): void {
  for (const listener of [...listeners]) listener()
}

/** Hear that an org policy changed, so what was derived from it is derived again. */
export function onOrgFileSharingPolicyChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The plane answered, and the answer was a refusal rather than an outage. */
function isRefusal(error: unknown): boolean {
  return (
    error instanceof CollabError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  )
}

export interface GetOrgFileSharingPolicyOptions {
  /** Do not serve a held policy older than this revision. */
  minRevision?: number
  /** Ask the plane even when a policy is held. */
  refresh?: boolean
  /**
   * When the plane cannot be reached, answer with the held policy as long as
   * it was confirmed within this many milliseconds. Never applies to a
   * refusal, nor to a policy known to have changed since. Absent: the failure
   * is thrown.
   */
  staleOnOutageMs?: number
}

/**
 * The org's policy. Served from the cache unless it is older than
 * `minRevision`, or `refresh` is set.
 */
export async function getOrgFileSharingPolicy(
  context: PolicyContext,
  options: GetOrgFileSharingPolicyOptions = {}
): Promise<CollabFileSharingPolicy> {
  const key = cacheKey(context)
  const acceptable = (held: HeldPolicy | undefined): held is HeldPolicy =>
    held !== undefined && held.policy.revision >= (options.minRevision ?? 0)
  const held = cache.get(key)
  if (acceptable(held) && !options.refresh) return held.policy
  for (;;) {
    const epoch = epochOf(context)
    let fresh: CollabFileSharingPolicy
    try {
      fresh = await context.client.getFileSharingPolicy(context.orgId)
    } catch (error) {
      const last = cache.get(key)
      if (
        acceptable(last) &&
        !isRefusal(error) &&
        Date.now() - last.readAt <= (options.staleOnOutageMs ?? -1)
      ) {
        return last.policy
      }
      throw error
    }
    // The policy changed while this read was on its way: read again.
    if (epoch !== epochOf(context)) continue
    cache.set(key, { policy: fresh, readAt: Date.now() })
    return fresh
  }
}

/**
 * Save the org's policy over `baseRevision`. On success the cache holds the
 * saved revision; on a conflict the caller gets the error (carrying the
 * current policy) and the cache is dropped so the next read is fresh.
 */
export async function saveOrgFileSharingPolicy(
  context: PolicyContext,
  settings: CollabFileSharingSettings,
  baseRevision: number
): Promise<CollabFileSharingPolicy> {
  const key = cacheKey(context)
  try {
    const saved = await context.client.putFileSharingPolicy(context.orgId, {
      ...settings,
      baseRevision,
    })
    bumpEpoch(context)
    cache.set(key, { policy: saved, readAt: Date.now() })
    announce()
    return saved
  } catch (error) {
    bumpEpoch(context)
    cache.delete(key)
    throw error
  }
}

/**
 * The plane said this org's policy changed (`file_sharing_policy` on the
 * change feed): drop what is held and tell the listeners. A frame for the
 * revision already held, this device's own save, changes nothing.
 */
export function invalidateOrgFileSharingPolicy(
  target: { localAccountId: string; orgId: string },
  revision?: number
): void {
  const suffix = `\n${orgKey(target)}`
  const keys = [...cache.keys()].filter((key) => key.endsWith(suffix))
  if (
    revision !== undefined &&
    keys.length > 0 &&
    keys.every((key) => cache.get(key)!.policy.revision >= revision)
  ) {
    return
  }
  bumpEpoch(target)
  for (const key of keys) cache.delete(key)
  announce()
}

/**
 * Drop every cached policy. Entries are keyed by endpoint, account and org,
 * so an account switch never reads another's; tests use this to start clean.
 */
export function forgetOrgFileSharingPolicies(): void {
  cache.clear()
  epochs.clear()
}
