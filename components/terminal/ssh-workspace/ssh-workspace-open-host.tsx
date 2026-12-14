"use client"

/**
 * The one dialog that opens a lightweight SSH workspace (ADR-0082 D1.2,
 * amended by ADR-0235), mounted once in the main window as the terminal
 * module's effect.
 *
 * Every entry point (the saved host's card on `/devices`, the dock's
 * new-terminal menu, the command palette) only asks for it
 * (`requestSshWorkspaceOpen`). The flow:
 *
 * 1. a saved host, unless the request named one;
 * 2. a folder, through the SFTP browser in pick mode, unless the request named
 *    one (a recent workspace);
 * 3. the folder's real path, asked of the machine, which is the root the
 *    workspace is confined to and trusted under; asking also dials SFTP,
 *    which pins the server's key on a first connection;
 * 4. the trust check, asked fresh: a trusted folder opens at once, any other
 *    asks "Trust and open" or "Open in restricted mode";
 * 5. a NEW conversation bound to the folder, the chat pane brought forward,
 *    and an SSH terminal tab that changes into the folder.
 *
 * The terminal tab opens in both trust modes: it is the person typing, and
 * restricted mode limits what the workspace and its agent do, not the person.
 */

import { useCallback, useEffect, useInsertionEffect, useRef, useState } from "react"
import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import { useTranslations } from "next-intl"
import { ArrowLeftIcon, Loader2Icon, ServerIcon, TriangleAlertIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { RemoteFileBrowser } from "@/components/sftp/remote-file-browser"
import { useSshConnect } from "@/hooks/terminal/use-ssh-connect"
import { CHAT_ROUTE, isOnChatRoute } from "@/lib/chat/focus-session"
import { isMainAppWindow } from "@/lib/platform/window-role"
import { resolveSftpPath } from "@/lib/sftp/client"
import {
  canOpenWorkspaceOn,
  lightweightSshWorkspaceUnavailable,
  type LightweightSshWorkspaceUnavailable,
} from "@/lib/terminal/lightweight-ssh-workspace"
import { useSavedSshHosts } from "@/lib/terminal/saved-ssh-hosts"
import { getLiveSession } from "@/lib/terminal/session-registry"
import { isLocalSshHostScope, type SshHostProfile } from "@/lib/terminal/ssh-profiles"
import { sshHostSettingsHref } from "@/lib/terminal/terminal-settings-link"
import { sshWorkspaceLabel } from "@/lib/terminal/ssh-workspace-binding"
import {
  bindNewConversationToSshWorkspace,
  onSshWorkspaceOpenRequest,
  sshWorkspaceCdCommand,
  type SshWorkspaceOpenRequest,
} from "@/lib/terminal/ssh-workspace-open"
import {
  resolveRemoteWorkspaceTrust,
  trustRemoteWorkspace,
  type RemoteWorkspaceTrust,
} from "@/lib/terminal/ssh-workspace-trust"
import { normalizeRemoteRoot } from "@/lib/workspace/remote-trust"

export interface SshWorkspaceOpenHostDeps {
  unavailable: () => LightweightSshWorkspaceUnavailable | null
  /** The folder's real path on the machine (`sftp_realpath`). */
  realpath: (profileId: string, path: string) => Promise<string>
  resolveTrust: (profile: SshHostProfile, remoteRoot: string) => Promise<RemoteWorkspaceTrust>
  trust: (profile: SshHostProfile, remoteRoot: string) => Promise<RemoteWorkspaceTrust>
  bind: typeof bindNewConversationToSshWorkspace
}

const DEFAULT_DEPS: SshWorkspaceOpenHostDeps = {
  unavailable: () => lightweightSshWorkspaceUnavailable(),
  realpath: (profileId, path) => resolveSftpPath(profileId, path, { hostScope: "local" }),
  resolveTrust: (profile, remoteRoot) => resolveRemoteWorkspaceTrust(profile, remoteRoot),
  trust: (profile, remoteRoot) => trustRemoteWorkspace(profile, remoteRoot),
  bind: bindNewConversationToSshWorkspace,
}

type Step =
  | { kind: "closed" }
  | { kind: "host" }
  | { kind: "pick"; profileId: string; fromHostList: boolean }
  | { kind: "checking"; profileId: string; path: string }
  | { kind: "trust"; profileId: string; remoteRoot: string; trust: RemoteWorkspaceTrust }
  | { kind: "binding"; profileId: string; remoteRoot: string }

const UNAVAILABLE_KEY: Record<LightweightSshWorkspaceUnavailable, string> = {
  "not-desktop": "unavailable.notDesktop",
  "remote-host": "unavailable.remoteHost",
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The module effect: the dialog lives in the main window only. */
export default function SshWorkspaceOpenHostEffect() {
  const [main] = useState(() => isMainAppWindow())
  if (!main) return null
  return <SshWorkspaceOpenHost />
}

export function SshWorkspaceOpenHost({ deps = DEFAULT_DEPS }: { deps?: SshWorkspaceOpenHostDeps }) {
  const t = useTranslations("terminal.sshWorkspace")
  const router = useRouter()
  const pathname = usePathname()
  const hosts = useSavedSshHosts()
  // The async steps below read the latest hosts and deps when they resume;
  // both are committed in the earliest effect phase.
  const hostsRef = useRef(hosts)
  const depsRef = useRef(deps)
  useInsertionEffect(() => {
    hostsRef.current = hosts
    depsRef.current = deps
  })
  const [step, setStep] = useState<Step>({ kind: "closed" })
  const [error, setError] = useState<string | null>(null)
  /** The root the next connected terminal tab changes into. */
  const cdRoot = useRef<string | null>(null)

  const { connect, dialog: connectDialog } = useSshConnect({
    revealDock: true,
    onConnected: (sessionId) => {
      const root = cdRoot.current
      cdRoot.current = null
      if (root) void getLiveSession(sessionId)?.write(sshWorkspaceCdCommand(root))
    },
  })

  const profileOf = useCallback(
    (profileId: string) => hostsRef.current.find((host) => host.id === profileId) ?? null,
    []
  )

  const close = useCallback(() => {
    setStep({ kind: "closed" })
    setError(null)
  }, [])

  const bind = useCallback(
    async (profile: SshHostProfile, remoteRoot: string) => {
      setStep({ kind: "binding", profileId: profile.id, remoteRoot })
      setError(null)
      try {
        const title = sshWorkspaceLabel({ remoteRoot }, profile)
        await depsRef.current.bind({ profileId: profile.id, remoteRoot, title })
      } catch (cause) {
        setError(t("open.failed", { reason: message(cause) }))
        setStep({ kind: "pick", profileId: profile.id, fromHostList: false })
        return
      }
      close()
      if (!isOnChatRoute(pathname)) router.push(CHAT_ROUTE)
      cdRoot.current = remoteRoot
      void connect({ hostId: profile.id })
    },
    [close, connect, pathname, router, t]
  )

  const check = useCallback(
    async (profileId: string, path: string) => {
      const profile = profileOf(profileId)
      if (!profile || !canOpenWorkspaceOn(profile)) {
        setError(t(profile ? "open.hostUnusable" : "open.hostMissing"))
        setStep({ kind: "host" })
        return
      }
      setStep({ kind: "checking", profileId, path })
      setError(null)
      let remoteRoot: string | null
      let trust: RemoteWorkspaceTrust
      try {
        remoteRoot = normalizeRemoteRoot(await depsRef.current.realpath(profileId, path))
        if (!remoteRoot) throw new Error(t("open.badPath", { path }))
        trust = await depsRef.current.resolveTrust(profile, remoteRoot)
      } catch (cause) {
        setError(t("open.failed", { reason: message(cause) }))
        setStep({ kind: "pick", profileId, fromHostList: false })
        return
      }
      if (trust.state === "trusted") {
        await bind(profile, remoteRoot)
        return
      }
      setStep({ kind: "trust", profileId, remoteRoot, trust })
    },
    [bind, profileOf, t]
  )

  const handleRequest = useCallback(
    (request: SshWorkspaceOpenRequest) => {
      const reason = depsRef.current.unavailable()
      if (reason) {
        toast.error(t(UNAVAILABLE_KEY[reason]))
        return
      }
      setError(null)
      if (request.profileId && request.remoteRoot) {
        void check(request.profileId, request.remoteRoot)
      } else if (request.profileId) {
        const profile = profileOf(request.profileId)
        if (!profile || !canOpenWorkspaceOn(profile)) {
          setError(t(profile ? "open.hostUnusable" : "open.hostMissing"))
          setStep({ kind: "host" })
          return
        }
        setStep({ kind: "pick", profileId: request.profileId, fromHostList: false })
      } else {
        setStep({ kind: "host" })
      }
    },
    [check, profileOf, t]
  )

  const handleRef = useRef(handleRequest)
  useInsertionEffect(() => {
    handleRef.current = handleRequest
  })
  useEffect(() => onSshWorkspaceOpenRequest((request) => handleRef.current(request)), [])

  const trustAndOpen = useCallback(
    async (profileId: string, remoteRoot: string) => {
      const profile = profileOf(profileId)
      if (!profile) return
      setError(null)
      try {
        const verdict = await depsRef.current.trust(profile, remoteRoot)
        if (verdict.state !== "trusted") {
          setError(t("open.trustRefused", { reason: verdict.error ?? verdict.state }))
          setStep({ kind: "trust", profileId, remoteRoot, trust: verdict })
          return
        }
      } catch (cause) {
        setError(t("open.trustRefused", { reason: message(cause) }))
        return
      }
      await bind(profile, remoteRoot)
    },
    [bind, profileOf, t]
  )

  const open = step.kind !== "closed"
  const profile =
    "profileId" in step ? (hosts.find((host) => host.id === step.profileId) ?? null) : null
  const profileName = profile?.name.trim() || ("profileId" in step ? step.profileId : "")
  const usable = hosts.filter((host) => isLocalSshHostScope(host.hostScope))

  return (
    <>
      {connectDialog}
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && step.kind !== "binding") close()
        }}
      >
        <DialogContent className="sm:max-w-2xl" data-testid="ssh-workspace-open-dialog">
          {step.kind === "host" ? (
            <>
              <DialogHeader>
                <DialogTitle>{t("open.hostTitle")}</DialogTitle>
                <DialogDescription>{t("open.hostDescription")}</DialogDescription>
              </DialogHeader>
              <p
                className="rounded-md border border-amber-500/40 bg-amber-500/5 px-2 py-1 text-xs font-medium text-amber-700 dark:text-amber-400"
                data-testid="ssh-workspace-open-badge"
              >
                {t("badge")}
              </p>
              {usable.length === 0 ? (
                <div className="space-y-2 text-sm" data-testid="ssh-workspace-open-no-hosts">
                  <p className="text-muted-foreground">{t("open.noHosts")}</p>
                  <Button asChild size="sm" variant="outline" onClick={close}>
                    <Link href={sshHostSettingsHref()}>{t("open.addHost")}</Link>
                  </Button>
                </div>
              ) : (
                <ul className="max-h-80 space-y-1 overflow-y-auto" aria-label={t("open.hostList")}>
                  {usable.map((host) => {
                    const ready = canOpenWorkspaceOn(host)
                    return (
                      <li key={host.id}>
                        <button
                          type="button"
                          disabled={!ready}
                          onClick={() =>
                            setStep({ kind: "pick", profileId: host.id, fromHostList: true })
                          }
                          className="flex w-full items-center gap-2 rounded-md border px-3 py-2 text-left text-sm hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
                          data-testid={`ssh-workspace-open-host-${host.id}`}
                        >
                          <ServerIcon
                            className="size-4 shrink-0 text-muted-foreground"
                            aria-hidden
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">
                              {host.name.trim() || host.host}
                            </span>
                            <span className="block truncate text-xs text-muted-foreground">
                              {ready
                                ? `${host.username}@${host.host}${host.port === 22 ? "" : `:${host.port}`}`
                                : t("open.hostIncomplete")}
                            </span>
                          </span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </>
          ) : null}

          {step.kind === "pick" ? (
            <>
              <DialogHeader>
                <DialogTitle>{t("open.pickTitle", { name: profileName })}</DialogTitle>
                <DialogDescription>{t("open.pickDescription")}</DialogDescription>
              </DialogHeader>
              <RemoteFileBrowser
                key={step.profileId}
                profileId={step.profileId}
                profileLabel={profileName}
                pick={{ onPick: (path) => void check(step.profileId, path) }}
              />
              {step.fromHostList ? (
                <DialogFooter>
                  <Button type="button" variant="ghost" onClick={() => setStep({ kind: "host" })}>
                    <ArrowLeftIcon className="size-3.5" aria-hidden />
                    {t("open.back")}
                  </Button>
                </DialogFooter>
              ) : null}
            </>
          ) : null}

          {step.kind === "checking" || step.kind === "binding" ? (
            <>
              <DialogHeader>
                <DialogTitle>
                  {step.kind === "checking" ? t("open.checkingTitle") : t("open.bindingTitle")}
                </DialogTitle>
                <DialogDescription>
                  {profileName}:{step.kind === "checking" ? step.path : step.remoteRoot}
                </DialogDescription>
              </DialogHeader>
              <p
                className="flex items-center gap-2 text-sm text-muted-foreground"
                role="status"
                data-testid="ssh-workspace-open-progress"
              >
                <Loader2Icon className="size-4 animate-spin" aria-hidden />
                {step.kind === "checking" ? t("open.checking") : t("open.binding")}
              </p>
            </>
          ) : null}

          {step.kind === "trust" ? (
            <>
              <DialogHeader>
                <DialogTitle>{t("open.trustTitle")}</DialogTitle>
                <DialogDescription>
                  {t("open.trustDescription", { workspace: `${profileName}:${step.remoteRoot}` })}
                </DialogDescription>
              </DialogHeader>
              <p
                className="rounded-md border border-amber-500/40 bg-amber-500/5 px-2 py-1 text-xs font-medium text-amber-700 dark:text-amber-400"
                data-testid="ssh-workspace-open-badge"
              >
                {t("badge")}
              </p>
              <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                <li>{t("open.trustExplainTrusted")}</li>
                <li>{t("open.trustExplainRestricted")}</li>
                <li>{t("open.trustExplainScope")}</li>
              </ul>
              {step.trust.state === "unpinned" || step.trust.state === "unavailable" ? (
                <p
                  className="flex items-start gap-1.5 text-xs text-muted-foreground"
                  data-testid="ssh-workspace-open-cannot-trust"
                >
                  <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                  {step.trust.state === "unpinned"
                    ? t("trust.state.unpinned")
                    : t("trust.unavailable", { reason: step.trust.error ?? "" })}
                </p>
              ) : null}
              <DialogFooter className="gap-2 sm:gap-2">
                <Button type="button" variant="ghost" onClick={close}>
                  {t("open.cancel")}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    const target = profileOf(step.profileId)
                    if (target) void bind(target, step.remoteRoot)
                  }}
                  data-testid="ssh-workspace-open-restricted"
                >
                  {t("open.openRestricted")}
                </Button>
                <Button
                  type="button"
                  disabled={step.trust.state !== "restricted"}
                  onClick={() => void trustAndOpen(step.profileId, step.remoteRoot)}
                  data-testid="ssh-workspace-open-trust"
                >
                  {t("open.trustAndOpen")}
                </Button>
              </DialogFooter>
            </>
          ) : null}

          {error ? (
            <p
              className="text-sm text-destructive"
              role="alert"
              data-testid="ssh-workspace-open-error"
            >
              {error}
            </p>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  )
}
