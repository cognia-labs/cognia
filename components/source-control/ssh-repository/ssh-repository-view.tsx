"use client"

/**
 * Source Control for a conversation that works in a folder on an SSH host,
 * while no repository of this machine is picked beside it. The folder is read
 * here, and what an agent did in it is reviewed and landed here. Everything
 * else is done in a terminal on that host, which the page says where a file
 * would be.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { BotIcon, FileSearchIcon, GitBranchIcon, RefreshCwIcon } from "lucide-react"
import {
  SshWorkspaceTrustControlView,
  sshWorkspaceTrustDisplayState,
} from "@/components/terminal/ssh-workspace/ssh-workspace-trust-control"
import { FeaturePageHeader } from "@/components/feature-shell/feature-page-header"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import type { PluginRepositories } from "@/hooks/scm/use-plugin-repositories"
import { useSshWorkspaceTrust } from "@/hooks/terminal/use-ssh-workspace-trust"
import { CapabilityList } from "../capabilities/capability-list"
import { PluginRepositoriesView } from "../plugin-repositories/plugin-repositories-view"
import { pluginChangeCount } from "../plugin-repositories/plugin-repository-list"
import { RootSwitcher } from "../root-switcher"
import { SshAgentChanges } from "./ssh-agent-changes"
import type { SshRepository } from "./use-ssh-repository"

const VIEWS = { changes: FileSearchIcon, agents: BotIcon } as const
type View = keyof typeof VIEWS

export function SshRepositoryView({
  repository: { binding, label },
  repositories,
}: {
  repository: SshRepository
  repositories: PluginRepositories
}) {
  const t = useTranslations("sourceControl")
  const [view, setView] = useState<View>("changes")
  const trust = useSshWorkspaceTrust(binding)
  const trustState = sshWorkspaceTrustDisplayState(trust)
  const changed = repositories.rows.reduce((sum, row) => sum + pluginChangeCount(row), 0)
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="ssh-repository-view">
      <FeaturePageHeader
        icon={<GitBranchIcon />}
        title={t("title")}
        description={label}
        tabs={{
          items: (Object.keys(VIEWS) as View[]).map((value) => ({
            value,
            label: t(`views.${value}`),
            icon: VIEWS[value],
            ...(value === "changes" && changed > 0 ? { count: changed } : {}),
            testId: `ssh-view-${value}`,
          })),
          value: view,
          onValueChange: (value) => setView(value as View),
          ariaLabel: t("views.label"),
        }}
        controls={
          <>
            {/* The way to a repository of this machine. */}
            <RootSwitcher />
            <Button
              variant="ghost"
              size="icon"
              className="size-7 text-muted-foreground hover:text-foreground"
              aria-label={t("actions.refresh")}
              onClick={() => void repositories.refresh()}
              data-testid="ssh-refresh"
            >
              <RefreshCwIcon className="size-3.5" />
            </Button>
          </>
        }
      />
      {/* Only while it keeps something from working here. A trusted folder is
          managed on the conversation's environment chip. */}
      {trustState === "trusted" || trustState === "checking" ? null : (
        <SshWorkspaceTrustControlView view={trust} className="shrink-0 border-b px-3 py-1.5" />
      )}
      <div className="flex min-h-0 flex-1 flex-col">
        {view === "agents" ? (
          <SshAgentChanges binding={binding} />
        ) : (
          <PluginRepositoriesView repositories={repositories}>
            <ScrollArea className="h-full">
              <div className="mx-auto max-w-md px-4 py-6">
                <h2 className="mb-3 text-sm font-medium">{t("capabilities.title")}</h2>
                <CapabilityList surface={{ layout: "wide", place: "ssh" }} />
              </div>
            </ScrollArea>
          </PluginRepositoriesView>
        )}
      </div>
    </div>
  )
}
