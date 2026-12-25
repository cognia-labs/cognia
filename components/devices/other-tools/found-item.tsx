"use client"

/** One thing that a tool knows: what it is, one main step, the rest behind "⋯". */

import { useTranslations } from "next-intl"
import Link from "next/link"
import { CopyIcon, MoreHorizontalIcon, PuzzleIcon } from "lucide-react"
import type { ReactNode } from "react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { useCopy } from "@/hooks/ui/use-copy"
import { originLabels, type FoundItem, type FoundOrigin } from "@/lib/devices/discovery-view"
import type { DiscoveryAction } from "@/lib/plugin/discovery/protocol"
import { sshHostSettingsHref } from "@/lib/terminal/terminal-settings-link"
import { providerSettingsHref } from "@/lib/settings/deep-link"

/** A list longer than this scrolls the menu off a phone. */
const LISTED_MODELS = 12

export interface FoundItemRowProps {
  item: FoundItem
  /** Cognia works on this Host now, so folders and models of it can be used. */
  usable: boolean
  /** The SSH hosts saved on this desktop can be the ones that the tool means. */
  sshHere: boolean
  busy: boolean
  onOpen: (item: Extract<FoundItem, { kind: "folder" }>) => void
  onAddModels: (item: Extract<FoundItem, { kind: "service" }>) => void
  onAction: (origin: FoundOrigin, action: DiscoveryAction) => void
}

export function FoundItemRow({
  item,
  usable,
  sshHere,
  busy,
  onOpen,
  onAddModels,
  onAction,
}: FoundItemRowProps) {
  const t = useTranslations("devices.otherTools.item")
  const { copy } = useCopy({ scope: "other-tools" })
  const copied = async (text: string) => {
    if (await copy(text)) toast.success(t("copied"))
    else toast.error(t("copyFailed"))
  }

  const copyable =
    item.kind === "folder"
      ? { label: t("copyPath"), text: item.path }
      : item.kind === "service"
        ? item.address && { label: t("copyAddress"), text: item.address }
        : item.sshAlias && { label: t("copyAlias"), text: item.sshAlias }
  const actions = item.origins.flatMap((origin) =>
    origin.actions.map((action) => ({ origin, action }))
  )
  const models = item.kind === "service" ? item.models : []

  return (
    <li
      className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2"
      data-testid={`found-${item.kind}`}
    >
      <div className="min-w-0 flex-1 basis-48">
        <div className="truncate text-sm font-medium" title={item.name}>
          {item.name}
        </div>
        <Facts item={item} />
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1">
        <MainStep
          item={item}
          usable={usable}
          sshHere={sshHere}
          busy={busy}
          onOpen={onOpen}
          onAddModels={onAddModels}
        />
        {copyable || actions.length > 0 || models.length > 0 ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="icon-sm" variant="ghost" aria-label={t("more", { name: item.name })}>
                <MoreHorizontalIcon aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64 max-w-[calc(100vw-2rem)]">
              {models.length > 0 ? (
                <>
                  <DropdownMenuLabel className="font-normal">
                    <span className="block text-xs text-muted-foreground">{t("modelList")}</span>
                    {models.slice(0, LISTED_MODELS).map((model) => (
                      <span key={model} className="block font-mono text-xs break-all">
                        {modelName(model)}
                      </span>
                    ))}
                    {models.length > LISTED_MODELS ? (
                      <span className="block text-xs">+{models.length - LISTED_MODELS}</span>
                    ) : null}
                  </DropdownMenuLabel>
                  {copyable || actions.length > 0 ? <DropdownMenuSeparator /> : null}
                </>
              ) : null}
              {copyable ? (
                <DropdownMenuItem onSelect={() => void copied(copyable.text)}>
                  <CopyIcon aria-hidden />
                  {copyable.label}
                </DropdownMenuItem>
              ) : null}
              {copyable && actions.length > 0 ? <DropdownMenuSeparator /> : null}
              {actions.map(({ origin, action }) => (
                <DropdownMenuItem
                  key={`${origin.source.endpointId}:${action.sourceId}:${action.actionId}`}
                  variant={action.risk === "destructive" ? "destructive" : "default"}
                  disabled={busy}
                  onSelect={() => onAction(origin, action)}
                >
                  <PuzzleIcon aria-hidden />
                  {t("pluginAction", { label: action.label, plugin: origin.source.pluginName })}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>
    </li>
  )
}

/** Some servers name a model by the path of its file. */
function modelName(model: string): string {
  return model.startsWith("/") ? (model.split("/").pop() ?? model) : model
}

function Facts({ item }: { item: FoundItem }) {
  const t = useTranslations("devices.otherTools.item")
  const facts: ReactNode[] = []
  if (item.kind === "service") {
    facts.push(t("models", { count: item.models.length }))
    if (item.address) facts.push(<code key="address">{new URL(item.address).host}</code>)
  } else if (item.kind === "folder") {
    if (item.branch) facts.push(<code key="branch">{item.branch}</code>)
    facts.push(
      <code key="path" title={item.path}>
        {item.path}
      </code>
    )
    if (item.place === "another-host") facts.push(t("anotherHost"))
    if (item.place === "unknown") facts.push(t("unknownPlace"))
  } else {
    if (item.kind === "host" && item.sshAlias && item.sshAlias !== item.name) {
      facts.push(<code key="alias">{item.sshAlias}</code>)
    }
    if (item.platform) facts.push(item.platform)
  }
  if (item.detail) facts.push(item.detail)
  // A model service often has the name of its source.
  const labels = originLabels(item).filter((label) => label !== item.name)
  if (labels.length > 0) facts.push(labels.join(", "))
  return (
    // Space and no dots between them: a dot would start a line that wraps.
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
      {facts.map((fact, index) => (
        <span key={index} className="max-w-full min-w-0 truncate">
          {fact}
        </span>
      ))}
    </div>
  )
}

function MainStep({
  item,
  usable,
  sshHere,
  busy,
  onOpen,
  onAddModels,
}: Pick<FoundItemRowProps, "item" | "usable" | "sshHere" | "busy" | "onOpen" | "onAddModels">) {
  const t = useTranslations("devices.otherTools.item")
  const variant = item.inUse ? "ghost" : "outline"
  if (item.kind === "folder") {
    return item.place === "this-host" && usable ? (
      <Button size="sm" variant={variant} disabled={busy} onClick={() => onOpen(item)}>
        {t("open")}
      </Button>
    ) : null
  }
  if (item.kind === "service") {
    if (!usable || !item.address) return null
    return item.inUse ? (
      <Button size="sm" variant="ghost" asChild>
        <Link href={providerSettingsHref()}>{t("openModelSettings")}</Link>
      </Button>
    ) : (
      <Button size="sm" variant={variant} disabled={busy} onClick={() => onAddModels(item)}>
        {t("addModels")}
      </Button>
    )
  }
  // An environment is a Cognia-like app of its own. There is no way in from here.
  return item.kind === "host" && item.sshAlias && sshHere ? (
    <Button size="sm" variant={variant} asChild>
      <Link href={sshHostSettingsHref(item.sshHostId)}>{t(item.inUse ? "sshOpen" : "ssh")}</Link>
    </Button>
  ) : null
}
