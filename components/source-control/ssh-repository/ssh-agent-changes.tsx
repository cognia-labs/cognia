"use client"

import { useMemo } from "react"
import type { SessionSshWorkspaceBinding } from "@/lib/terminal/ssh-workspace-binding"
import { AgentChangesView } from "../agent-changes/agent-changes-view"
import { createSshScm } from "./ssh-scm"

/** The changesets of a folder on an SSH host, read and landed through its Git. */
export function SshAgentChanges({ binding }: { binding: SessionSshWorkspaceBinding }) {
  const { host, service } = useMemo(() => createSshScm(binding), [binding])
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AgentChangesView
        rootDir={binding.remoteRoot}
        projectId={null}
        host={host}
        service={service}
      />
    </div>
  )
}
