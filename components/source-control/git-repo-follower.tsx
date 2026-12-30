"use client"

import { useGitAutoFetch } from "@/hooks/git/use-git-auto-fetch"
import { useGitRepoFollower } from "@/hooks/git/use-git-repo-follower"

/**
 * The desktop shell's Source Control background: the repository binding with its
 * watcher, and the opt-in fetch timer. Draws nothing. A component of its own so
 * its store subscriptions do not re-render the shell around it.
 */
export function GitRepoFollower() {
  useGitRepoFollower()
  useGitAutoFetch()
  return null
}
