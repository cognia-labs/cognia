/**
 * Whether the desktop host knows who is signed in on this profile, and the
 * one way to fix it when it does not.
 *
 * Signing in mirrors the person onto the host best-effort (`completeSignIn`):
 * a companion server that never started leaves the sign-in standing and the
 * host unaware. The identity tab shows that standing instead of hiding it and
 * offers a retry. A retry binds only the person the profile is signed in as
 * right now, re-read at the moment of the click: a sign-out or a different
 * person in between makes it refuse rather than bind somebody.
 */

import { isTauri } from "@/lib/tauri"

import { readCloudSessionState, type CloudSessionState } from "./cloud-session"
import { bindHostPerson, readHostPerson, type HostPersonDeps } from "./host-person"

/**
 * - `connected`: the host records this person.
 * - `not-linked`: the host records nobody for the profile.
 * - `another-person`: the host records someone else. Not overwritten
 *   silently; a retry for the signed-in person replaces it explicitly.
 * - `unavailable`: the host could not be asked.
 * - `not-applicable`: no desktop host in this shell.
 */
export type HostLinkState =
  "connected" | "not-linked" | "another-person" | "unavailable" | "not-applicable"

export interface HostLinkDeps {
  host?: HostPersonDeps
  readState?: (localAccountId: string) => Promise<CloudSessionState>
}

/** What the host records, compared with the person the profile is signed in as. */
export async function readHostLink(
  localAccountId: string,
  userId: string,
  deps: HostLinkDeps = {}
): Promise<HostLinkState> {
  // Asked first: `readHostPerson` answers null both off the desktop and for
  // "nothing recorded", and those mean different things here.
  if (!(deps.host?.isDesktop ?? isTauri)()) return "not-applicable"
  let recorded
  try {
    recorded = await readHostPerson(localAccountId, deps.host)
  } catch {
    return "unavailable"
  }
  if (!recorded?.userId) return "not-linked"
  return recorded.userId === userId || recorded.canonicalUserId === userId
    ? "connected"
    : "another-person"
}

export class HostLinkRetryRefused extends Error {
  constructor() {
    super("The profile is no longer signed in as the person the retry was for.")
    this.name = "HostLinkRetryRefused"
  }
}

/** Mirror the signed-in person onto the host again, only if it is still `userId`. */
export async function retryHostLink(
  localAccountId: string,
  userId: string,
  deps: HostLinkDeps = {}
): Promise<HostLinkState> {
  const state = await (
    deps.readState ?? ((id: string) => readCloudSessionState({ localAccountId: id }))
  )(localAccountId)
  if (state.status !== "active" || state.identity.userId !== userId) {
    throw new HostLinkRetryRefused()
  }
  await bindHostPerson(
    {
      localAccountId,
      userId: state.identity.userId,
      ...(state.identity.orgId ? { orgId: state.identity.orgId } : {}),
      accessToken: state.session.accessToken,
    },
    deps.host
  )
  return readHostLink(localAccountId, userId, deps)
}
