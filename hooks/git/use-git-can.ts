"use client"

import { useCallback } from "react"

import { useRuntimeSnapshot } from "@/hooks/use-runtime-snapshot"
import { resolveGitOperationAvailability } from "@/lib/git/commands"

/** Whether this client may run a Git command on the Host it is connected to now. */
export function useGitCan(): (command: string) => boolean {
  const snapshot = useRuntimeSnapshot()
  return useCallback(
    (command) => resolveGitOperationAvailability(snapshot, command).state === "available",
    [snapshot]
  )
}
