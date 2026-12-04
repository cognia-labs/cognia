"use client"

/**
 * The org this profile's collaboration plane is scoped to right now, read from
 * the binding alone.
 *
 * Kept apart from `runtime-client.ts` on purpose: that file builds a client
 * (token reader, platform fetch, the HTTP client), and the readers here sit in
 * the shell's eager bundle (the workspace switcher's "Shared with you" group,
 * F30) and on every org-keyed mirror read (F25). Knowing WHICH org needs none
 * of that.
 */

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { UserBindingRegistry } from "@/lib/identity/user-binding"

import { loadCollabConnection } from "./connection"

/** The collaboration context an E2E run injects instead of a signed-in binding. */
export interface CollabE2EContext {
  orgId: string
  userId: string
  baseUrl: string
  accessToken: string
}

declare global {
  interface Window {
    __cogniaCollabE2EContext?: CollabE2EContext
  }
}

/** The injected E2E context: an explicit one, else the window's in an E2E build. */
export function collabE2EContext(explicit?: CollabE2EContext): CollabE2EContext | undefined {
  return (
    explicit ??
    (process.env.NEXT_PUBLIC_E2E === "1" && typeof window !== "undefined"
      ? window.__cogniaCollabE2EContext
      : undefined)
  )
}

export interface ReadCurrentCollabOrgIdDeps {
  localAccountId?: string
  registry?: Pick<UserBindingRegistry, "get">
  e2eContext?: CollabE2EContext
}

/**
 * The current org, or `null` when there is none (no server configured, nobody
 * signed in, no org).
 *
 * Reads the binding only: no client, no token, no network. For the readers of
 * the org-keyed mirrors (`collabOrgWorkspaces`, the rosters, plans, runs and
 * issues), which must never answer for a workspace id without saying which
 * org's workspace it is (F25).
 */
export async function readCurrentCollabOrgId(
  deps: ReadCurrentCollabOrgIdDeps = {}
): Promise<string | null> {
  const e2eContext = collabE2EContext(deps.e2eContext)
  if (e2eContext) return e2eContext.orgId
  const localAccountId = deps.localAccountId ?? getActiveAccountId()
  if (!loadCollabConnection(localAccountId)) return null
  const binding = await (deps.registry ?? new UserBindingRegistry()).get(localAccountId)
  return binding?.orgId && binding.userId ? binding.orgId : null
}
