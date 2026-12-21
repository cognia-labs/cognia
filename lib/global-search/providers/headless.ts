/**
 * Headless / workflow-safe built-in search provider roster (ADR-0129).
 *
 * Excludes the shell/UI-only providers (`actions`, `navigation`, `settings`,
 * `host` workbench panels / plugin quick actions, and `files`) whose items
 * carry callback actions or UI-only components — and whose static graphs pull
 * `components/settings/*`, `components/<id>/module.ui.ts`, `@dnd-kit/sortable`,
 * and `lucide-catalog.generated.json` into the headless Brain bundle.
 */

import { registerGlobalSearchProvider } from "../registry"
import type { GlobalSearchProvider } from "../types"
import { botsProvider } from "./bots"
import { devicesProvider } from "./devices"
import { gitBranchesProvider, gitWorktreesProvider } from "./git"
import { inboxContactsProvider, inboxProvider } from "./inbox"
import { issuesProvider } from "./issues"
import { memoriesProvider, skillsProvider, templatesProvider, workflowsProvider } from "./library"
import { createMessagesProvider, type MessagesProviderDeps } from "./messages"
import { charactersProvider, teamsProvider } from "./people"
import { piPackagesProvider } from "./pi-packages"
import { sessionsProvider } from "./sessions"
import { sitesProvider } from "./sites"
import { mcpServersProvider, pluginsProvider, scheduledTasksProvider } from "./system"
import { workspacesProvider } from "./workspaces"

export interface HeadlessBuiltinProviderOptions {
  /** Streaming / dirty rows the message engine should scan ahead of the index. */
  messages?: MessagesProviderDeps
}

/** Headless-safe built-in providers, in registration order. */
export function headlessBuiltinGlobalSearchProviders(
  options: HeadlessBuiltinProviderOptions = {}
): GlobalSearchProvider[] {
  return [
    sessionsProvider,
    createMessagesProvider(options.messages),
    charactersProvider,
    teamsProvider,
    workspacesProvider,
    workflowsProvider,
    skillsProvider,
    memoriesProvider,
    templatesProvider,
    scheduledTasksProvider,
    pluginsProvider,
    mcpServersProvider,
    inboxProvider,
    inboxContactsProvider,
    piPackagesProvider,
    issuesProvider,
    devicesProvider,
    botsProvider,
    sitesProvider,
    gitBranchesProvider,
    gitWorktreesProvider,
  ]
}

/** Register (or refresh) the headless built-in providers. Returns their ids. */
export function registerHeadlessBuiltinGlobalSearchProviders(
  options: HeadlessBuiltinProviderOptions = {}
): string[] {
  const providers = headlessBuiltinGlobalSearchProviders(options)
  for (const provider of providers) {
    registerGlobalSearchProvider(provider)
  }
  return providers.map((provider) => provider.id)
}
