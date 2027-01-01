"use client"

import { useCallback } from "react"
import { useGitStore } from "@/stores/git/git-store"

/**
 * Words for a pull request that were not sent yet, kept with the commit
 * messages being written: leaving the tab does not lose them.
 */
export function usePullRequestDraft(
  /** The pull request's id, or what stands for one that is still to be opened. */
  subject: string,
  part: string
): [string, (text: string) => void] {
  const key = `pull-request\u0000${subject}\u0000${part}`
  const text = useGitStore((s) => s.commitDraft[key] ?? "")
  const setCommitDraft = useGitStore((s) => s.setCommitDraft)
  return [text, useCallback((next: string) => setCommitDraft(key, next), [key, setCommitDraft])]
}
