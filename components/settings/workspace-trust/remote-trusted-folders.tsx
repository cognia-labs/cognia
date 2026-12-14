"use client"

/**
 * The folders on SSH machines this desktop trusts, for lightweight SSH
 * workspaces (ADR-0082 D1.2), listed in Workspace Trust settings beside the
 * local ones.
 *
 * They live in the same trust file as the local folders (`remotes`), keyed by
 * the saved SSH host, the server's host keys this desktop pinned when the
 * folder was trusted, and the folder on that machine
 * (`lib/workspace/remote-trust.ts`). Always this desktop's own file: the SSH
 * profiles and pinned keys are here, even while the window drives another
 * Host. An entry whose host keys no longer match the server's is listed too,
 * since it is still in the file, and says it no longer covers anything.
 */

import { useCallback, useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { Trash2Icon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { useSavedSshHosts } from "@/lib/terminal/saved-ssh-hosts"
import {
  getSelfTrustListing,
  onRemoteTrustChange,
  parseRemoteTrustKey,
  revokeRemoteTrust,
  type ParsedRemoteTrustKey,
} from "@/lib/workspace/remote-trust"

export interface RemoteTrustedFoldersDeps {
  list: () => Promise<{ remotes?: string[]; error?: string }>
  revoke: (key: string) => Promise<unknown>
}

const DEFAULT_DEPS: RemoteTrustedFoldersDeps = {
  list: () => getSelfTrustListing(),
  revoke: (key) => revokeRemoteTrust(key),
}

type State =
  | { kind: "loading" }
  | {
      kind: "ready"
      entries: { key: string; parsed: ParsedRemoteTrustKey | null }[]
      writable: boolean
    }
  | { kind: "unavailable"; error: string }

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function shortFingerprint(fingerprint: string): string {
  const [, digest = fingerprint] = fingerprint.split(":", 2)
  return digest.length > 12 ? `${digest.slice(0, 12)}…` : digest
}

export function RemoteTrustedFolders({ deps = DEFAULT_DEPS }: { deps?: RemoteTrustedFoldersDeps }) {
  const t = useTranslations("settings.workspaceTrust.remote")
  const hosts = useSavedSshHosts()
  const [state, setState] = useState<State>({ kind: "loading" })
  const [changeError, setChangeError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const listing = await deps.list()
      setState({
        kind: "ready",
        entries: (listing.remotes ?? []).map((key) => ({ key, parsed: parseRemoteTrustKey(key) })),
        writable: !listing.error,
      })
    } catch (error) {
      setState({ kind: "unavailable", error: message(error) })
    }
  }, [deps])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async Host read
    void refresh()
    return onRemoteTrustChange(() => void refresh())
  }, [refresh])

  const revoke = async (key: string) => {
    setChangeError(null)
    try {
      await deps.revoke(key)
    } catch (error) {
      setChangeError(message(error))
    }
    await refresh()
  }

  return (
    <section className="space-y-2" data-testid="workspace-trust-remote">
      <div className="space-y-0.5">
        <Label>{t("label")}</Label>
        <p className="text-sm text-muted-foreground">{t("hint")}</p>
      </div>
      {state.kind === "unavailable" ? (
        <p className="text-sm text-destructive" data-testid="workspace-trust-remote-unavailable">
          {t("unavailable", { error: state.error })}
        </p>
      ) : null}
      {changeError ? (
        <p className="text-sm text-destructive" role="alert">
          {t("changeFailed", { error: changeError })}
        </p>
      ) : null}
      {state.kind === "ready" && state.entries.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("none")}</p>
      ) : null}
      {state.kind === "ready" && state.entries.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {state.entries.map(({ key, parsed }) => {
            const host = parsed
              ? hosts.find((candidate) => candidate.id === parsed.profileId)
              : null
            const hostName = host?.name.trim() || parsed?.profileId || t("unknownHost")
            return (
              <li
                key={key}
                className="flex items-center gap-2 rounded-md border border-transparent bg-muted/60 px-2 py-1.5"
                data-testid="workspace-trust-remote-entry"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-mono text-xs">
                    {parsed ? `${hostName}:${parsed.remoteRoot}` : key}
                  </span>
                  <span className="block truncate text-[11px] text-muted-foreground">
                    {parsed
                      ? t("keys", {
                          keys: parsed.hostKeyFingerprints.map(shortFingerprint).join(", "),
                        })
                      : t("unreadable")}
                    {parsed && !host ? ` · ${t("hostRemoved")}` : ""}
                  </span>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="shrink-0 gap-1"
                  disabled={!state.writable}
                  onClick={() => void revoke(key)}
                  aria-label={t("revokeAria", {
                    folder: parsed ? `${hostName}:${parsed.remoteRoot}` : key,
                  })}
                >
                  <Trash2Icon className="size-3.5" />
                  {t("revoke")}
                </Button>
              </li>
            )
          })}
        </ul>
      ) : null}
    </section>
  )
}
