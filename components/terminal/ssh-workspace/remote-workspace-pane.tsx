"use client"

/**
 * The dock's Workspace pane for a conversation bound to a lightweight SSH
 * workspace (ADR-0082 D1.2): the remote folder's tree and one file open in an
 * editor, both over the workspace facade.
 *
 * Everything goes through `openLightweightSshWorkspace`, the same door the
 * agent's tools use, so the tree and the editor are confined to the root and
 * refused writes in restricted mode by the layer below them, not by this
 * component. What this component adds is honesty about it: an untrusted
 * folder's tree is read-only and its editor read-only, with "Trust this
 * folder" right above them, so nobody is offered an edit that will be refused.
 */

import { useCallback, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Loader2Icon, SaveIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { languageFromPath } from "@/components/editor/editor-language"
import { LightCodeEditor } from "@/components/editor/light-code-editor"
import { ProjectFileTree } from "@/components/editor/project/project-file-tree"
import { useSshWorkspaceTrust } from "@/hooks/terminal/use-ssh-workspace-trust"
import type { FileTreeFailure, FileTreeOperation } from "@/lib/files/file-tree-failure"
import {
  lightweightSshWorkspaceUnavailable,
  openLightweightSshWorkspace,
  type LightweightSshWorkspaceHandle,
} from "@/lib/terminal/lightweight-ssh-workspace"
import {
  sshWorkspaceLabel,
  type SessionSshWorkspaceBinding,
} from "@/lib/terminal/ssh-workspace-binding"
import { cn } from "@/lib/utils"

import { SshWorkspaceTrustControl } from "./ssh-workspace-trust-control"

/** The most an editor tab reads; a larger file is named, not loaded. */
export const REMOTE_EDITOR_READ_LIMIT = 2 * 1024 * 1024

/**
 * Render it keyed by the folder (`${profileId}:${remoteRoot}`), as the dock
 * does: the open file and the notice belong to one binding, and a new key is
 * what drops them when the conversation is bound elsewhere.
 */
export interface RemoteWorkspacePaneProps {
  binding: SessionSshWorkspaceBinding
  layout?: "desktop" | "mobile"
  /** Test seam: the facade. */
  open?: (binding: SessionSshWorkspaceBinding) => LightweightSshWorkspaceHandle
}

type OpenFile =
  | { relPath: string; status: "loading" }
  | { relPath: string; status: "ready"; saved: string; draft: string }
  | { relPath: string; status: "binary" }
  | { relPath: string; status: "tooLarge"; size: number }
  | { relPath: string; status: "failed"; reason: string }

function codeOf(error: unknown): string | null {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === "string" ? code : null
  }
  return null
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function RemoteWorkspacePane({
  binding: given,
  layout = "desktop",
  open = openLightweightSshWorkspace,
}: RemoteWorkspacePaneProps) {
  // The caller derives the binding from the session row on every render; the
  // handle and its tree deps follow the folder, not the object.
  const { profileId, remoteRoot } = given
  const binding = useMemo<SessionSshWorkspaceBinding>(
    () => ({ kind: "ssh", profileId, remoteRoot }),
    [profileId, remoteRoot]
  )
  const t = useTranslations("terminal.sshWorkspace")
  const tSftp = useTranslations("sftp.browser")
  const unavailable = lightweightSshWorkspaceUnavailable()
  const trustView = useSshWorkspaceTrust(binding)
  const trusted = trustView.trust?.state === "trusted"

  const opened = useMemo(() => {
    try {
      return { handle: open(binding), error: null as string | null }
    } catch (error) {
      return { handle: null, error: messageOf(error) }
    }
  }, [binding, open])
  const handle = opened.handle
  const treeDeps = useMemo(() => handle?.fileTreeDeps() ?? null, [handle])

  const [file, setFile] = useState<OpenFile | null>(null)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const readSeq = useRef(0)

  const explain = useCallback(
    (error: unknown, path: string): string => {
      const code = codeOf(error)
      if (code === "lightweight_ssh_workspace_untrusted") return t("pane.refusedUntrusted")
      if (code === "remote_workspace_outside_root") return t("pane.outsideRoot", { path })
      return messageOf(error)
    },
    [t]
  )

  const onFailure = useCallback(
    (failure: FileTreeFailure, _operation: FileTreeOperation, relPath: string) => {
      const path = relPath || binding.remoteRoot
      if (failure.code === "lightweight_ssh_workspace_untrusted") {
        setNotice(t("pane.refusedUntrusted"))
      } else if (failure.code === "remote_workspace_outside_root") {
        setNotice(t("pane.outsideRoot", { path }))
      } else {
        setNotice(
          `${tSftp(`failure.${failure.kind}`, { path })}${failure.detail ? ` ${failure.detail}` : ""}`
        )
      }
    },
    [binding.remoteRoot, t, tSftp]
  )

  const openFile = useCallback(
    async (relPath: string) => {
      if (!handle) return
      const seq = ++readSeq.current
      setFile({ relPath, status: "loading" })
      try {
        const entry = await handle.stat(relPath)
        if (seq !== readSeq.current) return
        if (entry.size > REMOTE_EDITOR_READ_LIMIT) {
          setFile({ relPath, status: "tooLarge", size: entry.size })
          return
        }
        const text = await handle.readFile(relPath, { maxBytes: REMOTE_EDITOR_READ_LIMIT })
        if (seq !== readSeq.current) return
        setFile(
          text.includes("\u0000")
            ? { relPath, status: "binary" }
            : { relPath, status: "ready", saved: text, draft: text }
        )
      } catch (error) {
        if (seq !== readSeq.current) return
        setFile({ relPath, status: "failed", reason: explain(error, relPath) })
      }
    },
    [explain, handle]
  )

  const save = useCallback(async () => {
    if (!handle || file?.status !== "ready" || file.draft === file.saved) return
    setSaving(true)
    try {
      await handle.writeFile(file.relPath, file.draft)
      setFile({ ...file, saved: file.draft })
      toast.success(t("pane.saved", { name: file.relPath }))
    } catch (error) {
      toast.error(t("pane.saveFailed", { reason: explain(error, file.relPath) }))
    } finally {
      setSaving(false)
    }
  }, [explain, file, handle, t])

  if (unavailable) {
    return (
      <Empty className="h-full border-0" data-testid="remote-workspace-unavailable">
        <EmptyHeader>
          <EmptyTitle>{t("pane.unavailableTitle")}</EmptyTitle>
          <EmptyDescription>
            {t(unavailable === "remote-host" ? "unavailable.remoteHost" : "unavailable.notDesktop")}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  if (!handle || !treeDeps) {
    return (
      <Empty className="h-full border-0" data-testid="remote-workspace-invalid">
        <EmptyHeader>
          <EmptyTitle>{t("pane.invalidTitle")}</EmptyTitle>
          <EmptyDescription>{opened.error}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  const label = sshWorkspaceLabel(binding, trustView.profile)
  const dirty = file?.status === "ready" && file.draft !== file.saved

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="remote-workspace-pane">
      <div className="space-y-2 border-b px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 flex-1 truncate font-mono text-xs" title={label}>
            {label}
          </p>
          <span
            className="rounded border border-amber-500/40 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-400"
            data-testid="remote-workspace-badge"
          >
            {t("badge")}
          </span>
        </div>
        <SshWorkspaceTrustControl binding={binding} />
        {notice ? (
          <p
            className="text-xs text-destructive"
            role="alert"
            data-testid="remote-workspace-notice"
          >
            {notice}
          </p>
        ) : null}
      </div>
      <div
        className={cn(
          "grid min-h-0 flex-1",
          layout === "mobile"
            ? "grid-rows-[minmax(0,40%)_1fr]"
            : "grid-cols-[minmax(10rem,35%)_1fr]"
        )}
      >
        <div
          className={cn("min-h-0 overflow-hidden", layout === "mobile" ? "border-b" : "border-r")}
        >
          <ProjectFileTree
            rootPath={binding.remoteRoot}
            activePath={file?.relPath ?? null}
            onOpenFile={(relPath) => void openFile(relPath)}
            deps={treeDeps}
            onFailure={onFailure}
            readOnly={!trusted}
          />
        </div>
        <div className="flex min-h-0 flex-col" data-testid="remote-workspace-editor">
          {file === null ? (
            <p className="p-4 text-sm text-muted-foreground">{t("pane.openFileHint")}</p>
          ) : (
            <>
              <div className="flex items-center gap-2 border-b px-3 py-1.5 text-xs">
                <span className="min-w-0 flex-1 truncate font-mono" title={file.relPath}>
                  {file.relPath}
                  {dirty ? ` · ${t("pane.unsaved")}` : ""}
                </span>
                {file.status === "ready" ? (
                  trusted ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!dirty || saving}
                      onClick={() => void save()}
                      data-testid="remote-workspace-save"
                    >
                      {saving ? (
                        <Loader2Icon className="size-3.5 animate-spin" aria-hidden />
                      ) : (
                        <SaveIcon className="size-3.5" aria-hidden />
                      )}
                      {t("pane.save")}
                    </Button>
                  ) : (
                    <span
                      className="text-muted-foreground"
                      data-testid="remote-workspace-read-only"
                    >
                      {t("pane.readOnly")}
                    </span>
                  )
                ) : null}
              </div>
              <div className="min-h-0 flex-1 overflow-hidden">
                {file.status === "loading" ? (
                  <p
                    className="flex items-center gap-2 p-4 text-sm text-muted-foreground"
                    role="status"
                  >
                    <Loader2Icon className="size-4 animate-spin" aria-hidden />
                    {t("pane.loading")}
                  </p>
                ) : file.status === "binary" ? (
                  <p className="p-4 text-sm text-muted-foreground">{t("pane.binary")}</p>
                ) : file.status === "tooLarge" ? (
                  <p className="p-4 text-sm text-muted-foreground">
                    {t("pane.tooLarge", { size: Math.ceil(file.size / 1024) })}
                  </p>
                ) : file.status === "failed" ? (
                  <p className="p-4 text-sm text-destructive" role="alert">
                    {t("pane.loadFailed", { reason: file.reason })}
                  </p>
                ) : (
                  <LightCodeEditor
                    value={file.draft}
                    onChange={(next) =>
                      setFile((current) =>
                        current?.status === "ready" && current.relPath === file.relPath
                          ? { ...current, draft: next }
                          : current
                      )
                    }
                    language={languageFromPath(file.relPath)}
                    readOnly={!trusted}
                    diagnostics={false}
                  />
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
