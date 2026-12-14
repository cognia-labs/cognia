"use client"

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { ShieldCheckIcon, Trash2Icon } from "lucide-react"

import { SettingsCard } from "../common/settings-section"
import { Switch } from "@/components/ui/switch"
import { Label } from "@/components/ui/label"
import { Button } from "@/components/ui/button"
import { useSettingsStore } from "@/stores/settings"
import {
  getHostTrustListing,
  setHostTrustEnforced,
  type HostTrustListing,
} from "@/lib/workspace/host-trust"
import { revokeWorkspaceRoot } from "@/lib/workspace/trust-actions"
import { isTauri } from "@/lib/platform/detect"
import { RemoteTrustedFolders } from "./remote-trusted-folders"

type Listing =
  | { kind: "loading" }
  | { kind: "ready"; listing: HostTrustListing }
  | {
      kind: "unavailable"
      error: string
    }

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Workspace Trust settings (ADR-0040, 2026-11-24 amendment, D23): the Host's
 * trust file — its enforcement switch and its trusted folders, which the
 * desktop, the CLI and every agent run read — plus this app's own choice of
 * when to ask. Mirrors VS Code's "Security › Workspace Trust" pane. On the
 * desktop it also lists the folders on SSH machines this desktop trusts for
 * lightweight SSH workspaces (ADR-0082 D1.2), which only a desktop holds.
 */
export function WorkspaceTrustSection() {
  const t = useTranslations("settings.workspaceTrust")
  const settings = useSettingsStore((s) => s.settings)
  const save = useSettingsStore((s) => s.save)
  const promptOnSwitch = settings?.workspaceTrust?.promptOnSwitch === true

  const [state, setState] = useState<Listing>({ kind: "loading" })
  const [desktop] = useState(() => isTauri())
  const [changeError, setChangeError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      setState({ kind: "ready", listing: await getHostTrustListing() })
    } catch (error) {
      setState({ kind: "unavailable", error: message(error) })
    }
  }, [])
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async Host read
    void refresh()
  }, [refresh])

  const listing = state.kind === "ready" ? state.listing : null
  const enforce = listing?.enforce !== false
  // A Host that cannot be asked, or a file it cannot use, takes no change.
  const writable = listing !== null && !listing.error

  const change = async (action: () => Promise<unknown>) => {
    setChangeError(null)
    try {
      await action()
    } catch (error) {
      setChangeError(message(error))
    }
    await refresh()
  }

  return (
    <SettingsCard
      icon={<ShieldCheckIcon className="size-5" />}
      title={t("title")}
      description={t("description")}
    >
      <div className="space-y-8">
        <section className="space-y-4">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="ws-trust-enabled">{t("enabledLabel")}</Label>
              <p className="text-sm text-muted-foreground">{t("enabledHint")}</p>
            </div>
            <Switch
              id="ws-trust-enabled"
              aria-label={t("enabledLabel")}
              checked={enforce}
              disabled={!writable}
              onCheckedChange={(v) => void change(() => setHostTrustEnforced(v))}
            />
          </div>

          <div className="flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="ws-trust-prompt">{t("promptOnSwitchLabel")}</Label>
              <p className="text-sm text-muted-foreground">{t("promptOnSwitchHint")}</p>
            </div>
            <Switch
              id="ws-trust-prompt"
              aria-label={t("promptOnSwitchLabel")}
              checked={promptOnSwitch}
              disabled={!enforce}
              onCheckedChange={(v) => void save({ workspaceTrust: { promptOnSwitch: v } })}
            />
          </div>
        </section>

        <section className="space-y-2">
          <Label>{t("trustedFoldersLabel")}</Label>
          {state.kind === "unavailable" ? (
            <p className="text-sm text-destructive" data-testid="workspace-trust-unavailable">
              {t("hostUnavailable", { error: state.error })}
            </p>
          ) : null}
          {listing?.error ? (
            <p className="text-sm text-destructive" data-testid="workspace-trust-file-broken">
              {t("fileBroken", { error: listing.error })}
            </p>
          ) : null}
          {changeError ? (
            <p className="text-sm text-destructive" role="alert">
              {t("changeFailed", { error: changeError })}
            </p>
          ) : null}
          {listing && !listing.error && listing.folders.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t("noTrusted")}</p>
          ) : null}
          {listing && listing.folders.length > 0 ? (
            <ul className="flex flex-col gap-1">
              {listing.folders.map((folder) => (
                <li
                  key={folder}
                  className="flex items-center gap-2 rounded-md border border-transparent bg-muted/60 px-2 py-1.5"
                >
                  <span className="min-w-0 flex-1 truncate font-mono text-xs">{folder}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="shrink-0 gap-1"
                    disabled={!writable}
                    onClick={() => void change(() => revokeWorkspaceRoot(folder))}
                  >
                    <Trash2Icon className="size-3.5" />
                    {t("revoke")}
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          {listing ? (
            <p className="text-xs text-muted-foreground" data-testid="workspace-trust-file">
              {t("filePath", { path: listing.file })}
            </p>
          ) : null}
        </section>

        {desktop ? <RemoteTrustedFolders /> : null}
      </div>
    </SettingsCard>
  )
}

export default WorkspaceTrustSection
