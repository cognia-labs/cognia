"use client"

/**
 * Display names for the person ids a team files list carries, read from the
 * local copy of the org's people. An id with no name yet is left out, and the
 * list shows the id, which still says whose it is.
 */

import { useClientLiveQuery } from "@/hooks/data/use-client-live-query"
import { listUsers } from "@/lib/db/identity"

const NONE: ReadonlyMap<string, string> = new Map()

export function usePersonNames(userIds: readonly string[]): ReadonlyMap<string, string> {
  const key = [...new Set(userIds)].sort().join("\n")
  const names = useClientLiveQuery<ReadonlyMap<string, string>>(
    async () => {
      if (!key) return NONE
      const users = await listUsers(key.split("\n"))
      return new Map(users.map((user) => [user.id, user.displayName]))
    },
    [key],
    NONE
  )
  return names ?? NONE
}
