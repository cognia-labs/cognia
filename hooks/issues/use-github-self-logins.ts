"use client"

/** `readGithubSelfLogins`, live. Empty until the first read lands. */

import { useClientLiveQuery } from "@/hooks/data"
import { readGithubSelfLogins } from "@/lib/issues/github-self"

const NO_LOGINS: readonly string[] = []

export function useGithubSelfLogins(): readonly string[] {
  return useClientLiveQuery(readGithubSelfLogins, [], NO_LOGINS) ?? NO_LOGINS
}
