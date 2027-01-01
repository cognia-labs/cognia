"use client"

/**
 * Who a commit is from, four answers that are easily taken for one another:
 * the author Git writes into it, the signature that proves it, the sign-off
 * line in its message, and the account a push goes in with. Each says where it
 * is set and can be tried out without changing anything.
 */

import { useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet"
import { Spinner } from "@/components/ui/spinner"
import { useGitCan } from "@/hooks/git/use-git-can"
import { useGitRead } from "@/hooks/git/use-git-read"
import {
  gitIdentityReport,
  gitPushCheck,
  gitSigningTest,
  runGitUserAction,
} from "@/lib/git/commands"
import { gitErrorDetail } from "@/lib/git/load"
import type {
  GitConfigValue,
  GitIdentityReport,
  GitRemoteIdentity,
} from "@cognia/plugin-contract/types/git/index"
import { SignatureLabel } from "./commit-signature"
import { GitIdentityDialog } from "./git-identity-dialog"
import { ReadError } from "./read-error"

interface IdentityPanelProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  rootDir: string
  /** What Git said when it could not sign a commit just now. */
  signingFailure?: string | null
  /** Try that commit again. */
  onRetry?: () => void
}

export function IdentityPanel({
  open,
  onOpenChange,
  rootDir,
  signingFailure = null,
  onRetry,
}: IdentityPanelProps) {
  const t = useTranslations("sourceControl.identity")
  const can = useGitCan()
  const [editing, setEditing] = useState(false)
  const read = useGitRead(`${rootDir}\u0000identity`, () => gitIdentityReport(rootDir), {
    enabled: open,
  })
  const report = read.data
  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="right" className="w-full sm:max-w-md" data-testid="identity-panel">
          <SheetHeader>
            <SheetTitle>{t("panel.title")}</SheetTitle>
            <SheetDescription>{t("panel.description")}</SheetDescription>
          </SheetHeader>
          {signingFailure ? (
            <div
              role="alert"
              className="mx-4 space-y-1.5 rounded-lg bg-destructive/8 px-2.5 py-2 text-xs"
              data-testid="identity-signing-failure"
            >
              <p className="font-medium">{t("signing.commitFailed")}</p>
              <p className="break-words whitespace-pre-wrap text-muted-foreground">
                {signingFailure}
              </p>
              {onRetry ? (
                <Button
                  size="sm"
                  className="h-7 px-2.5 text-xs pointer-coarse:h-11"
                  onClick={onRetry}
                  data-testid="identity-retry-commit"
                >
                  {t("signing.commitAgain")}
                </Button>
              ) : null}
            </div>
          ) : null}
          {read.error ? <ReadError message={read.error} onRetry={read.retry} /> : null}
          <ScrollArea className="min-h-0 flex-1">
            {report ? (
              <div className="space-y-5 px-4 pb-6 text-[13px]">
                <AuthorPart
                  report={report}
                  onEdit={can("git_set_identity") ? () => setEditing(true) : undefined}
                />
                <SigningPart
                  // A result is about the settings it was tried with.
                  key={JSON.stringify(report.signing)}
                  rootDir={rootDir}
                  signing={report.signing}
                  canTest={can("git_signing_test")}
                />
                <Part title={t("signoff.title")}>
                  <p className="text-xs text-muted-foreground">{t("signoff.description")}</p>
                </Part>
                <Part title={t("push.title")}>
                  {report.remotes.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t("push.none")}</p>
                  ) : (
                    <ul className="space-y-3">
                      {report.remotes.map((remote) => (
                        <RemotePart
                          key={`${remote.name}\u0000${remote.url}`}
                          rootDir={rootDir}
                          remote={remote}
                          canCheck={can("git_push_check")}
                        />
                      ))}
                    </ul>
                  )}
                </Part>
              </div>
            ) : null}
          </ScrollArea>
        </SheetContent>
      </Sheet>
      <GitIdentityDialog
        open={editing}
        repoPath={rootDir}
        commitWaiting={false}
        onOpenChange={setEditing}
        onSaved={read.retry}
      />
    </>
  )
}

function Part({
  title,
  aside,
  children,
}: {
  title: string
  aside?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="space-y-1">
      <div className="flex min-h-7 items-center gap-2">
        <h3 className="text-xs text-muted-foreground">{title}</h3>
        {aside ? <div className="ml-auto shrink-0">{aside}</div> : null}
      </div>
      {children}
    </section>
  )
}

/** A setting, and the level that decides it. */
function Setting({ value, missing }: { value: GitConfigValue | null; missing: string }) {
  const t = useTranslations("sourceControl.identity")
  if (!value) return <p className="text-warning-ink">{missing}</p>
  return (
    <p className="flex flex-wrap items-baseline gap-x-2">
      <span className="min-w-0 break-all">{value.value ?? t("hiddenValue")}</span>
      <Scope scope={value.scope} />
    </p>
  )
}

const SCOPES = ["system", "global", "local", "worktree", "command", "environment"] as const

function Scope({ scope }: { scope: string }) {
  const t = useTranslations("sourceControl.identity.scope")
  const known = SCOPES.find((candidate) => candidate === scope)
  return <span className="text-[11px] text-muted-foreground">{known ? t(known) : scope}</span>
}

function AuthorPart({ report, onEdit }: { report: GitIdentityReport; onEdit?: () => void }) {
  const t = useTranslations("sourceControl.identity.author")
  return (
    <>
      <Part
        title={t("title")}
        aside={
          onEdit ? (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs pointer-coarse:h-11"
              onClick={onEdit}
              data-testid="identity-edit"
            >
              {t("change")}
            </Button>
          ) : null
        }
      >
        <Setting value={report.authorName} missing={t("noName")} />
        <Setting value={report.authorEmail} missing={t("noEmail")} />
      </Part>
      {report.committerName || report.committerEmail ? (
        <Part title={t("committer")}>
          <Setting value={report.committerName ?? report.authorName} missing={t("noName")} />
          <Setting value={report.committerEmail ?? report.authorEmail} missing={t("noEmail")} />
        </Part>
      ) : null}
    </>
  )
}

/** One thing that can be tried: running, what came of it, or why it failed. */
function useAttempt<T>(run: () => Promise<T>) {
  const [state, setState] = useState<{ busy: boolean; result?: T; error?: string }>({
    busy: false,
  })
  const start = async () => {
    setState({ busy: true })
    try {
      setState({ busy: false, result: await run() })
    } catch (error) {
      setState({ busy: false, error: gitErrorDetail(error) })
    }
  }
  return { ...state, start }
}

function SigningPart({
  rootDir,
  signing,
  canTest,
}: {
  rootDir: string
  signing: GitIdentityReport["signing"]
  canTest: boolean
}) {
  const t = useTranslations("sourceControl.identity.signing")
  const tSignature = useTranslations("sourceControl.signature")
  const test = useAttempt(() => runGitUserAction("git_signing_test", () => gitSigningTest(rootDir)))
  return (
    <Part
      title={t("title")}
      aside={
        <Button
          size="sm"
          variant="ghost"
          className="h-7 gap-1.5 px-2 text-xs pointer-coarse:h-11"
          disabled={!canTest || test.busy}
          onClick={() => void test.start()}
          data-testid="identity-test-signature"
        >
          {test.busy ? <Spinner className="size-3" /> : null}
          {t("test")}
        </Button>
      }
    >
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span>
          {signing.enabled ? t("on", { format: tSignature(`format.${signing.format}`) }) : t("off")}
        </span>
        {signing.enabledBy ? <Scope scope={signing.enabledBy} /> : null}
      </p>
      {signing.key ? (
        <div className="flex items-baseline gap-2">
          <span className="shrink-0 text-muted-foreground">{t("key")}</span>
          <Setting value={signing.key} missing="" />
        </div>
      ) : null}
      {signing.enabled && !signing.key ? (
        <p className="text-xs text-muted-foreground">
          {t(signing.format === "ssh" ? "noSshKey" : "defaultKey")}
        </p>
      ) : null}
      {signing.keyFileMissing ? (
        <p className="text-xs text-destructive">{t("keyFileMissing")}</p>
      ) : null}
      {signing.format === "ssh" && !signing.allowedSigners ? (
        <p className="text-xs text-muted-foreground">{t("noAllowedSigners")}</p>
      ) : null}
      <div role="status" className="text-xs" data-testid="identity-test-result">
        {test.result ? (
          <p className="flex flex-wrap items-center gap-x-1.5">
            {t("testDone")} <SignatureLabel signature={test.result} />
          </p>
        ) : test.error ? (
          <p className="break-words whitespace-pre-wrap text-destructive">
            {t("testFailed", { error: test.error })}
          </p>
        ) : null}
      </div>
    </Part>
  )
}

function RemotePart({
  rootDir,
  remote,
  canCheck,
}: {
  rootDir: string
  remote: GitRemoteIdentity
  canCheck: boolean
}) {
  const t = useTranslations("sourceControl.identity.push")
  const check = useAttempt(() =>
    runGitUserAction("git_push_check", () => gitPushCheck(rootDir, { remote: remote.name }))
  )
  const over =
    remote.protocol === "ssh" ? "ssh" : remote.protocol.startsWith("http") ? "http" : null
  return (
    <li data-testid={`identity-remote-${remote.name}`}>
      <div className="flex min-h-7 items-center gap-2">
        <span className="font-medium">{remote.name}</span>
        <span className="min-w-0 truncate text-xs text-muted-foreground" title={remote.url}>
          {remote.host ?? remote.url}
        </span>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto h-7 shrink-0 gap-1.5 px-2 text-xs pointer-coarse:h-11"
          disabled={!canCheck || check.busy}
          onClick={() => void check.start()}
          data-testid={`identity-check-${remote.name}`}
        >
          {check.busy ? <Spinner className="size-3" /> : null}
          {t("check")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {over === "ssh"
          ? t("ssh", { user: remote.user ?? "git" })
          : over === "http"
            ? remote.hasEmbeddedSecret
              ? t("embedded")
              : remote.credentialHelpers.length > 0
                ? t("helpers", { helpers: remote.credentialHelpers.join(", ") })
                : t("noHelper")
            : t("local")}
        {over === "http" && remote.user ? ` ${t("asUser", { user: remote.user })}` : null}
      </p>
      <div role="status" className="text-xs">
        {check.result ? (
          <p className={check.result.behindRemote ? "text-warning-ink" : "text-success-ink"}>
            {t(
              check.result.behindRemote ? "behind" : check.result.upToDate ? "upToDate" : "allowed"
            )}
          </p>
        ) : check.error ? (
          <p className="break-words whitespace-pre-wrap text-destructive">
            {t("refused", { error: check.error })}
          </p>
        ) : null}
      </div>
    </li>
  )
}
