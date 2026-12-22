"use client"

// The compact card of Discover's strips (suggested, featured).

import type { ReactNode } from "react"

import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card"
import type { PluginMarketplaceEntry } from "@/hooks/plugins/use-plugin-marketplace"

import { InstallButton } from "./_shared/install-button"
import { InstalledMarker } from "./_shared/installed-marker"
import { PluginVersionBadge } from "./_shared/plugin-version-badge"
import { PluginFavoriteButton } from "./marketplace/plugin-favorite-button"

interface Props {
  entry: PluginMarketplaceEntry
  installed: boolean
  installing: boolean
  installLabel: string
  installingLabel: string
  onInstall: () => void
  onUninstall?: () => void
  /** Makes the name open the plugin. */
  onView?: () => void
  /** Why the card is here, above the install row. */
  reason?: ReactNode
  /** Extra controls beside the favorite toggle. */
  actions?: ReactNode
}

export function PluginDiscoveryCard({
  entry,
  installed,
  installing,
  installLabel,
  installingLabel,
  onInstall,
  onUninstall,
  onView,
  reason,
  actions,
}: Props) {
  return (
    <Card className="flex flex-col gap-0 py-0">
      <CardHeader className="gap-0.5 px-3 pt-3">
        <CardTitle className="min-w-0 truncate text-sm">
          {onView ? (
            <Button
              type="button"
              variant="link"
              className="h-auto max-w-full justify-start p-0 text-left text-foreground"
              onClick={onView}
            >
              <span className="truncate">{entry.name}</span>
            </Button>
          ) : (
            entry.name
          )}
        </CardTitle>
        <div className="truncate text-xs text-muted-foreground">{entry.id}</div>
        <CardAction className="flex items-center">
          <PluginFavoriteButton entry={entry} />
          {actions}
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-2 px-3 py-2">
        {entry.description && (
          <p className="line-clamp-3 text-xs text-muted-foreground">{entry.description}</p>
        )}
        {reason && <p className="text-xs">{reason}</p>}
      </CardContent>
      <CardFooter className="mt-auto justify-between gap-2 px-3 pb-3">
        <PluginVersionBadge version={entry.version} variant="outline" />
        <div className="flex shrink-0 items-center gap-1">
          {installed && <InstalledMarker />}
          <InstallButton
            installed={installed}
            installing={installing}
            onInstall={onInstall}
            onUninstall={onUninstall}
            installLabel={installLabel}
            installingLabel={installingLabel}
            className="pointer-coarse:h-10"
          />
        </div>
      </CardFooter>
    </Card>
  )
}
