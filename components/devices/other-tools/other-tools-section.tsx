"use client"

/**
 * "Other tools": the chapter of a Host's page with what other tools already
 * have there (ADR-0279), grouped by what it is for.
 *
 * A row gives nothing by itself. Its one main step is the way that Cognia has
 * anyway: open a folder as a workspace, add a model source, set up an SSH
 * host. What is already in use is folded away at the end.
 */

import { useTranslations } from "next-intl"
import dynamic from "next/dynamic"
import { useRouter } from "next/navigation"
import { ChevronRightIcon, PlusIcon, PuzzleIcon, RefreshCwIcon } from "lucide-react"
import { useMemo, useState } from "react"
import { toast } from "sonner"

import { AddEndpointDialog } from "@/components/plugins/endpoints/add-endpoint-dialog"
import { EndpointSignInDialog } from "@/components/plugins/endpoints/endpoint-sign-in-dialog"
import { HostApprovalNotice } from "@/components/plugins/endpoints/host-approval-notice"
import { ConfirmActionDialog } from "@/components/shared/confirm-action-dialog"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useDiscoveryReads, type DiscoveryOverviewState } from "@/hooks/devices/use-discovery"
import { useModelSources, type ModelSourceDraft } from "@/hooks/devices/use-model-sources"
import { useHostApproval } from "@/hooks/plugins/use-host-approval"
import {
  groupFound,
  sourceStatus,
  type FoundFolder,
  type FoundItem,
  type FoundOrigin,
  type FoundService,
} from "@/lib/devices/discovery-view"
import type { DeviceRow } from "@/lib/devices/types"
import {
  changeDiscovery,
  DiscoveryRequestError,
  type DiscoveryHostRef,
} from "@/lib/plugin/discovery/client"
import type {
  DiscoveryAction,
  DiscoveryKind,
  DiscoveryOverview,
  DiscoverySource,
} from "@/lib/plugin/discovery/protocol"
import { providerSettingsHref } from "@/lib/settings/deep-link"
import { useSavedSshHosts } from "@/lib/terminal/saved-ssh-hosts"
import { registerApprovedWorkspaceOnHost } from "@/lib/workspace/host-approved-fs"

import { DeviceSection } from "../device-section"
import { FoundItemRow } from "./found-item"
import { RecordActionDialog } from "./record-action-dialog"
import { SourceChip } from "./source-chip"

const CustomProviderDialog = dynamic(
  () =>
    import("@/components/settings/provider/custom-provider-dialog").then(
      (module) => module.CustomProviderDialog
    ),
  { ssr: false }
)

const NO_SSH_HOSTS: ReturnType<typeof useSavedSshHosts> = []

type Open =
  | { dialog: "add"; pluginId: string; declarationId: string; replaces?: string }
  | {
      dialog: "sign-in"
      endpoint: { pluginId: string; endpointId: string; label: string; pluginName: string }
    }
  | { dialog: "remove"; source: DiscoverySource }
  | { dialog: "action"; origin: FoundOrigin; action: DiscoveryAction }
  | { dialog: "models"; draft: ModelSourceDraft }

export interface OtherToolsSectionProps {
  row: DeviceRow
  host: DiscoveryHostRef
  /** Read by the page, which leaves the section out when there is nothing in it. */
  overview: DiscoveryOverview
  reload: DiscoveryOverviewState["reload"]
  /** For stories. The Host is asked when it is left out. */
  load?: Parameters<typeof useDiscoveryReads>[2]
  change?: typeof changeDiscovery
}

export function OtherToolsSection({
  row,
  host,
  overview,
  reload,
  load,
  change = changeDiscovery,
}: OtherToolsSectionProps) {
  const t = useTranslations("devices.otherTools")
  const tEndpoints = useTranslations("plugins.endpoints")
  const router = useRouter()
  const hostName = row.label
  // The dialogs say "this device" for the desktop the person sits at.
  const hostLabel = host === null ? undefined : hostName
  const usable = row.runtime.isRoutingTarget
  // The same alias on another Host may name another machine.
  const savedSshHosts = useSavedSshHosts()
  const sshHosts = host === null ? savedSshHosts : NO_SSH_HOSTS
  const { states, refresh, refreshAll, start } = useDiscoveryReads(host, overview, load)
  const { origins: modelOrigins, add: addModels } = useModelSources()
  const [open, setOpen] = useState<Open | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const removal = useHostApproval()

  const groups = useMemo(
    () => groupFound(overview, states, { modelOrigins, sshHosts }),
    [modelOrigins, overview, sshHosts, states]
  )
  const shown = [
    { id: "services", items: groups.services },
    { id: "folders", items: groups.folders },
    { id: "hosts", items: groups.hosts },
  ].filter(({ items }) => items.length > 0)
  const reading = [...states.values()].some(({ loading }) => loading)
  const statuses = overview.sources.map((source) => ({
    source,
    status: sourceStatus(source, states),
  }))
  // A source with a problem says so itself.
  const quiet = shown.length === 0 && !reading && statuses.some(({ status }) => !status.remedy)

  const close = () => setOpen(null)
  const signIn = (source: DiscoverySource) => setOpen({ dialog: "sign-in", endpoint: source })

  const openFolder = async (item: FoundFolder) => {
    setBusyKey(item.key)
    try {
      const workspace = await registerApprovedWorkspaceOnHost(item.path, item.name)
      if (!workspace) throw new Error("not opened")
      toast.success(t("item.opened", { name: workspace.name }))
      reload()
    } catch {
      toast.error(t("item.openFailed", { name: item.name }))
    } finally {
      setBusyKey(null)
    }
  }

  const addModelSource = async (item: FoundService) => {
    const { address } = item
    if (!address) return
    setBusyKey(item.key)
    try {
      const draft = await addModels({ ...item, address })
      if (draft) setOpen({ dialog: "models", draft })
      else {
        toast.success(t("item.modelsAdded", { name: item.name }), {
          action: {
            label: t("item.openModelSettings"),
            onClick: () => router.push(providerSettingsHref({ provider: item.engine })),
          },
        })
      }
    } catch {
      toast.error(t("item.modelsAddFailed", { name: item.name }))
    } finally {
      setBusyKey(null)
    }
  }

  const remove = (source: DiscoverySource) => {
    close()
    void removal.run(
      async () => {
        await change(host, {
          op: "remove",
          pluginId: source.pluginId,
          endpointId: source.endpointId,
        })
        toast.success(t("removal.removed", { label: source.label }))
        reload()
      },
      (error) => {
        const code = error instanceof DiscoveryRequestError ? error.code : "failed"
        toast.error(tEndpoints(`error.${code}`, { host: hostName }))
        reload()
      }
    )
  }

  const rows = (items: FoundItem[]) => (
    <ul className="divide-y divide-border/60">
      {items.map((item) => (
        <FoundItemRow
          key={item.key}
          item={item}
          usable={usable}
          sshHere={host === null}
          busy={busyKey === item.key}
          onOpen={(folder) => void openFolder(folder)}
          onAddModels={(service) => void addModelSource(service)}
          onAction={(origin, action) => setOpen({ dialog: "action", origin, action })}
        />
      ))}
    </ul>
  )

  return (
    <DeviceSection
      id="other-tools"
      title={t("title")}
      icon={PuzzleIcon}
      description={t("description", { host: hostName })}
      meta={
        overview.supported ? (
          <span className="flex items-center gap-1">
            <AddButton
              kinds={overview.kinds}
              onChoose={({ pluginId, declarationId }) =>
                setOpen({ dialog: "add", pluginId, declarationId })
              }
            />
            {overview.sources.length > 0 ? (
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={t("refresh")}
                title={t("refresh")}
                disabled={reading}
                onClick={refreshAll}
              >
                <RefreshCwIcon aria-hidden className={reading ? "motion-safe:animate-spin" : ""} />
              </Button>
            ) : null}
          </span>
        ) : undefined
      }
    >
      <div className="space-y-4" data-testid="other-tools-section">
        <HostApprovalNotice approval={removal} host={hostName} />
        {!overview.supported ? (
          <p className="text-sm text-muted-foreground">{t("unsupported")}</p>
        ) : overview.sources.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("empty", { host: hostName })}</p>
        ) : (
          <>
            <ul className="flex flex-wrap gap-2">
              {statuses.map(({ source, status }) => (
                <SourceChip
                  key={source.endpointId}
                  source={source}
                  status={status}
                  hostName={hostName}
                  onRefresh={() => refresh(source)}
                  onChooseAgain={() =>
                    setOpen({
                      dialog: "add",
                      pluginId: source.pluginId,
                      declarationId: source.declarationId,
                      replaces: source.endpointId,
                    })
                  }
                  onSignIn={() => signIn(source)}
                  onModelSettings={() => router.push(providerSettingsHref())}
                  onStart={(read) => start(source, read)}
                  onRemove={() => setOpen({ dialog: "remove", source })}
                />
              ))}
            </ul>
            {!usable && (groups.folders.length > 0 || groups.services.length > 0) ? (
              <p className="text-xs text-muted-foreground">
                {t("otherHostActive", { host: hostName })}
              </p>
            ) : null}
            {shown.map(({ id, items }) => (
              <div key={id} data-testid={`other-tools-${id}`}>
                <h4 className="text-xs font-medium text-muted-foreground">{t(`groups.${id}`)}</h4>
                {rows(items)}
              </div>
            ))}
            {quiet ? (
              <p className="text-sm text-muted-foreground">
                {t(groups.inUse.length > 0 ? "allInUse" : "nothingFound")}
              </p>
            ) : null}
            {groups.inUse.length > 0 ? (
              <Collapsible>
                <CollapsibleTrigger asChild>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="-ml-2 text-muted-foreground [&[data-state=open]>svg]:rotate-90"
                  >
                    <ChevronRightIcon aria-hidden className="transition-transform" />
                    {t("groups.inUse", { count: groups.inUse.length })}
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent>{rows(groups.inUse)}</CollapsibleContent>
              </Collapsible>
            ) : null}
          </>
        )}
      </div>

      {open?.dialog === "add" ? (
        <AddEndpointDialog
          host={host}
          hostLabel={hostLabel}
          pluginId={open.pluginId}
          declarationId={open.declarationId}
          replaces={open.replaces}
          change={change}
          onAdded={(added) => {
            reload()
            setOpen(added.kind === "mcp" ? { dialog: "sign-in", endpoint: added } : null)
          }}
          onClose={close}
        />
      ) : null}
      {open?.dialog === "sign-in" ? (
        <EndpointSignInDialog
          host={host}
          hostLabel={hostLabel}
          endpoint={open.endpoint}
          onClose={(signedIn) => {
            close()
            if (signedIn) reload()
          }}
        />
      ) : null}
      {open?.dialog === "action" ? (
        <RecordActionDialog
          host={host}
          hostName={hostName}
          origin={open.origin}
          action={open.action}
          onClose={(ran) => {
            const { source } = open.origin
            close()
            if (ran) refresh(source)
          }}
        />
      ) : null}
      {open?.dialog === "models" ? (
        <CustomProviderDialog
          open
          onOpenChange={(next) => !next && close()}
          editingProviderId={null}
          prefill={open.draft}
        />
      ) : null}
      {open?.dialog === "remove" ? (
        <ConfirmActionDialog
          open
          onOpenChange={(next) => !next && close()}
          title={t("removal.title", { label: open.source.label })}
          description={t(open.source.kind === "mcp" ? "removal.bodySignIn" : "removal.body", {
            label: open.source.label,
          })}
          confirmLabel={t("removal.remove")}
          cancelLabel={t("removal.keep")}
          onConfirm={() => remove(open.source)}
        />
      ) : null}
    </DeviceSection>
  )
}

/** One kind opens at once, several are a menu. */
function AddButton({
  kinds,
  onChoose,
}: {
  kinds: DiscoveryKind[]
  onChoose: (kind: DiscoveryKind) => void
}) {
  const t = useTranslations("devices.otherTools")
  const [only] = kinds
  if (!only) return null
  const face = (
    <>
      <PlusIcon aria-hidden />
      {t("add")}
    </>
  )
  if (kinds.length === 1) {
    return (
      <Button size="sm" variant="ghost" onClick={() => onChoose(only)}>
        {face}
      </Button>
    )
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="sm" variant="ghost">
          {face}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72 max-w-[calc(100vw-2rem)]">
        {kinds.map((kind) => (
          <DropdownMenuItem
            key={`${kind.pluginId}:${kind.declarationId}`}
            onSelect={() => onChoose(kind)}
          >
            {t("addKind", { label: kind.label, plugin: kind.pluginName })}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
