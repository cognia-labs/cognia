/**
 * What `lib/terminal/module.ts` contributes to global search (⌘K): the active
 * workspace's project actions (ADR-0268 P2) and the lightweight SSH
 * workspaces (ADR-0082 D1.2).
 */

import { projectActionsProvider } from "./project-actions-search"
import { sshWorkspaceOpenProvider, sshWorkspaceRecentsProvider } from "./ssh-workspace-search"

export const searchProviders = [
  projectActionsProvider,
  sshWorkspaceRecentsProvider,
  sshWorkspaceOpenProvider,
]
