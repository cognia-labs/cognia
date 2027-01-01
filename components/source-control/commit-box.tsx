"use client"

/**
 * Commit message box + split commit button. The dropdown offers amend, commit
 * & push, commit & sync, and a sign-off toggle (VSCode parity). Where the box
 * is offered `openPullRequest` (the desktop review surfaces, not the phone),
 * it also commits, pushes and opens the branch's pull request into the trunk,
 * titled by the commit message (ADR-0268); a conversation's review records
 * the pull request on the conversation, so CI and review feedback comes back
 * there.
 *
 * The message box carries its own footer: the AI "Generate" action, which runs
 * the agent the composer has selected (`useAiCommitMessage`) and names it, and
 * the platform's commit chord. While a message streams in it is shown in the
 * box, read-only, with a Stop control in place of Generate.
 *
 * A commit is one flow bound to what was on screen when it was started: the
 * repository, the branch and commit it goes on top of, the files it stages and,
 * for an amend, the commit it replaces. The flow marks the repository as
 * committing from the first step to the last, so a second commit cannot start
 * in between, and only what it committed itself is pushed afterwards.
 *
 * `compact` is the dock review's footer: the message box is one line until
 * it is focused or holds a message, so the list above keeps its height, and
 * `density="touch"` sizes every control for a finger (and the text at 16px,
 * which keeps iOS from zooming into the field).
 */

import { useCallback, useState } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ArrowUpFromLineIcon,
  CheckIcon,
  ChevronDownIcon,
  GitPullRequestIcon,
  RefreshCwIcon,
  SparklesIcon,
  SquareIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { ButtonGroup } from "@/components/ui/button-group"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group"
import { Kbd } from "@/components/ui/kbd"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { Spinner } from "@/components/ui/spinner"
import type { UseGitActionsResult } from "@/hooks/git/use-git-actions"
import { useAiCommitMessage } from "@/hooks/git/use-ai-commit-message"
import { useGitRead } from "@/hooks/git/use-git-read"
import { useSourceControlPrefs } from "@/hooks/git/use-source-control-prefs"
import { useCommandHistory, handleHistoryArrowKey } from "@/hooks/use-command-history"
import { GIT_DEFAULTS, useGitStore } from "@/stores/git/git-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { collectPaths } from "@/lib/git/change-paths"
import { gitLog } from "@/lib/git/commands"
import { expectedHead } from "@/lib/git/expectation"
import type { PostCommitAction } from "@/lib/git/panel-prefs"
import { openBranchPullRequest, pullRequestTextOf } from "@/lib/scm/pull-request"
import { openExternal } from "@/lib/tauri/opener"
import { formatKeybinding, toAriaKeyShortcuts } from "@/lib/shortcuts/utils"
import { cn } from "@/lib/utils"
import {
  DEFAULT_GIT_SETTINGS,
  type GitFileChange,
  type GitHeadExpectation,
  type GitPushTarget,
  type GitStatus,
} from "@cognia/plugin-contract/types/git/index"
import { GitIdentityDialog } from "./git-identity-dialog"

/** The chord that commits from the message box, in the stored-chord form. */
const COMMIT_SHORTCUT = "Ctrl+Enter"

/** What follows a commit: the configured post-commit action, or a pull request. */
type CommitFollowUp = PostCommitAction | "pull-request"

/** One press of Commit: everything it goes by, fixed when it was pressed. */
interface CommitAttempt {
  message: string
  amend: boolean
  signoff: boolean
  expected: GitHeadExpectation | undefined
  branch: string | null
  hasUpstream: boolean
  /** Staged first; empty when the index is committed as it is. */
  stagePaths: string[]
  followUp: CommitFollowUp
}

interface CommitBoxProps {
  rootDir: string
  /** The whole repository's status: a commit takes the whole index. */
  status: GitStatus
  /**
   * The unstaged changes the surface lists, when it lists only some of them.
   * Smart commit stages these and leaves the rest alone.
   */
  listedChanges?: readonly GitFileChange[]
  committing: boolean
  /** One line until focused or filled (the dock review's footer). */
  compact?: boolean
  density?: "compact" | "touch"
  actions: Pick<UseGitActionsResult, "commit" | "push" | "sync" | "stage"> &
    Partial<Pick<UseGitActionsResult, "can">>
  /** Offer "commit, push and open pull request"; `sessionId` is the conversation it belongs to. */
  openPullRequest?: { sessionId?: string }
}

export function CommitBox({
  rootDir,
  status,
  listedChanges = status.changes,
  committing,
  actions,
  compact = false,
  density = "compact",
  openPullRequest,
}: CommitBoxProps) {
  const t = useTranslations("sourceControl")
  const [focused, setFocused] = useState(false)
  const touch = density === "touch"
  const draft = useGitStore((s) => s.commitDraft[rootDir] ?? "")
  const collapsed = compact && !focused && draft === ""
  const setCommitDraft = useGitStore((s) => s.setCommitDraft)
  const amendTarget = useGitStore((s) =>
    s.amendTarget?.rootDir === rootDir ? s.amendTarget : null
  )
  const amend = amendTarget !== null
  const setAmend = useGitStore((s) => s.setAmend)
  const amendOid = amendTarget?.head ?? null
  const amended = useGitRead(
    `${rootDir}\u0000${amendOid ?? ""}`,
    () => gitLog(rootDir, 1, 0, amendOid ?? undefined),
    { enabled: amendOid !== null }
  )
  const [signoff, setSignoff] = useState(false)
  /** A commit waiting for a name and email, in the repository it was made in. */
  const [identityRetry, setIdentityRetry] = useState<{
    rootDir: string
    run: () => void
  } | null>(null)
  const aiEnabled = useSettingsStore(
    (s) =>
      s.settings?.gitSettings?.commitMessageAI?.enabled ??
      DEFAULT_GIT_SETTINGS.commitMessageAI.enabled
  )
  const ai = useAiCommitMessage(rootDir)
  const { prefs } = useSourceControlPrefs()
  const stagedCount = status.staged.length
  const unstagedCount = listedChanges.length
  const listsPart = unstagedCount < status.changes.length
  // Smart commit (VSCode parity): when nothing is staged but there are
  // working-tree changes, the primary Commit stages them all first. An amend
  // never does: "nothing staged" there means rewording the commit.
  const smartWillStage = prefs.smartCommit && !amend && stagedCount === 0 && unstagedCount > 0
  // ↑/↓ recall of prior commit messages for THIS repo (multi-line aware: the
  // arrows only step history on the first/last line, leaving normal caret
  // movement inside a multi-line message intact). Persisted per repo root.
  const history = useCommandHistory({ persistKey: `cmdhist:commit:${rootDir}` })
  const can = actions.can ?? (() => true)

  const canCommit =
    (draft.trim().length > 0 || amend) &&
    (stagedCount > 0 || amend || smartWillStage) &&
    !committing &&
    !ai.generating &&
    can("git_commit") &&
    (!smartWillStage || can("git_stage"))

  // Open (or find) the pull request for what was just pushed. Its failures are
  // the person's to read: the commit and the push already happened.
  const pullRequestSessionId = openPullRequest?.sessionId
  const proposeBranch = useCallback(
    async (message: string, branch: string, pushed: GitPushTarget) => {
      try {
        const result = await openBranchPullRequest({
          repoPath: rootDir,
          pushed,
          ...pullRequestTextOf(message),
          surface: "commit-box",
          ...(pullRequestSessionId ? { sessionId: pullRequestSessionId } : {}),
        })
        if (result.outcome === "refused") {
          toast.error(
            t(`commit.pullRequest.refused.${result.reason}`, {
              branch,
              number: result.opened?.number ?? 0,
            })
          )
          return
        }
        const { url, number } = result.pullRequest
        toast.success(t("commit.pullRequest.opened", { number }), {
          action: { label: t("commit.pullRequest.open"), onClick: () => void openExternal(url) },
        })
      } catch (error) {
        toast.error(
          t("commit.pullRequest.failed", {
            error: error instanceof Error ? error.message : String(error),
          })
        )
      }
    },
    [pullRequestSessionId, rootDir, t]
  )

  const runCommit = useCallback(
    async (attempt: CommitAttempt): Promise<"identityRequired" | undefined> => {
      const store = useGitStore.getState()
      if (store.running.some((entry) => entry.op === "commit" && entry.rootDir === rootDir)) return
      const finish = store.beginOp("commit", rootDir)
      try {
        if (attempt.stagePaths.length > 0 && (await actions.stage(attempt.stagePaths))) return
        const { message, amend, signoff, expected, branch } = attempt
        const { value: sha, error } = await actions.commit(message, { amend, signoff, expected })
        if (error) {
          return error.kind === "identityRequired" ? "identityRequired" : undefined
        }
        // Whatever was typed while this one was under way is the next message.
        const { commitDraft, amendTarget } = useGitStore.getState()
        if (commitDraft[rootDir] === message) setCommitDraft(rootDir, "")
        if (amendTarget?.rootDir === rootDir) setAmend(false)

        if (attempt.followUp === "none") return
        if (attempt.followUp === "sync" && attempt.hasUpstream) {
          await actions.sync()
          return
        }
        if (branch === null) {
          toast.error(t("commit.detachedPush"))
          return
        }
        // An existing tracking target may not be `origin`, so only a branch
        // that has none is published; that also leaves it synchronized.
        const pushed = await actions.push({
          branch,
          source: sha,
          ...(attempt.hasUpstream ? {} : { setUpstream: true }),
        })
        if (attempt.followUp === "pull-request" && pushed.value) {
          await proposeBranch(message, branch, pushed.value.target)
        }
      } finally {
        finish()
      }
    },
    [actions, proposeBranch, rootDir, setAmend, setCommitDraft, t]
  )

  function submit(attempt: CommitAttempt) {
    void runCommit(attempt).then((stopped) => {
      if (!stopped) return
      // What was to be staged already is.
      setIdentityRetry({ rootDir, run: () => submit({ ...attempt, stagePaths: [] }) })
    })
  }

  const doCommit = (followUp: CommitFollowUp = prefs.postCommit) => {
    if (!canCommit) return
    history.record(draft)
    submit({
      message: draft,
      amend,
      signoff,
      expected: amendTarget
        ? { branch: amendTarget.branch, head: amendTarget.head }
        : expectedHead(status),
      branch: status.branch,
      hasUpstream: status.upstream !== null,
      stagePaths: smartWillStage ? collectPaths(listedChanges) : [],
      followUp,
    })
  }

  // The label says what a click will commit: a count, "all" when smart commit
  // is about to stage the working tree, or an amend.
  const commitLabel = amend
    ? t("commit.amend")
    : smartWillStage
      ? t(listsPart ? "commit.commitListed" : "commit.commitAll", { count: unstagedCount })
      : stagedCount > 0
        ? t("commit.commitCount", { count: stagedCount })
        : t("commit.commit")
  const aiLabel = ai.agentName
    ? t("commit.ai.generateWith", { agent: ai.agentName })
    : t("commit.autoGenerateAI")
  const aiBlocked = stagedCount === 0
  // While a message streams in, the box shows it and cannot be edited: two
  // writers into one draft is how a half-typed sentence gets overwritten.
  const shownMessage = ai.generating ? ai.preview : draft

  const aiControl = aiEnabled ? (
    ai.generating ? (
      <InputGroupButton
        size={collapsed ? "icon-xs" : "xs"}
        className={cn("text-muted-foreground", touch && !collapsed && "h-9 px-3")}
        aria-label={t("commit.ai.stop")}
        onClick={ai.cancel}
        data-testid="commit-ai-stop"
      >
        <Spinner className="size-3.5" />
        {!collapsed && (
          <span className="truncate">
            {ai.agentName
              ? t("commit.ai.writingWith", { agent: ai.agentName })
              : t("commit.ai.generating")}
          </span>
        )}
        {!collapsed && <SquareIcon aria-hidden className="size-3 fill-current" />}
      </InputGroupButton>
    ) : (
      <Tooltip>
        <TooltipTrigger asChild>
          {/* A disabled button fires no pointer events, so the tooltip that
              says WHY it is disabled hangs off this wrapper instead. */}
          <span className="inline-flex" tabIndex={aiBlocked ? 0 : undefined}>
            <InputGroupButton
              size={collapsed ? "icon-xs" : "xs"}
              className={cn(
                "text-muted-foreground hover:text-foreground",
                touch && !collapsed && "h-9 px-3"
              )}
              disabled={aiBlocked}
              aria-label={aiLabel}
              onClick={() => void ai.generate()}
              data-testid="commit-ai-generate"
            >
              <SparklesIcon className="size-3.5" />
              {!collapsed && <span>{t("commit.ai.generate")}</span>}
              {!collapsed && ai.agentName && (
                <span
                  className="max-w-28 truncate text-muted-foreground/80"
                  data-testid="commit-ai-agent"
                >
                  · {ai.agentName}
                </span>
              )}
            </InputGroupButton>
          </span>
        </TooltipTrigger>
        <TooltipContent>{aiBlocked ? t("commit.ai.noStaged") : aiLabel}</TooltipContent>
      </Tooltip>
    )
  ) : null

  return (
    <div className="flex flex-col gap-2 p-2" data-testid="commit-box">
      {amendOid ? (
        <p
          className="truncate px-1 text-xs text-muted-foreground"
          title={amended.data?.[0]?.summary}
          data-testid="commit-amend-target"
        >
          {t("commit.amending", {
            sha: amendOid.slice(0, 7),
            subject: amended.data?.[0]?.summary ?? "",
          })}
        </p>
      ) : null}
      <InputGroup
        className={cn(
          "bg-background",
          ai.generating && "border-primary/40 ring-[3px] ring-primary/10"
        )}
        data-generating={ai.generating ? "true" : undefined}
      >
        <InputGroupTextarea
          value={shownMessage}
          readOnly={ai.generating}
          onChange={(e) => {
            setCommitDraft(rootDir, e.target.value)
            history.noteEdit()
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault()
              doCommit()
              return
            }
            if (ai.generating) return
            handleHistoryArrowKey(e, history, (v) => setCommitDraft(rootDir, v))
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          rows={collapsed ? 1 : GIT_DEFAULTS.commitBoxRows}
          placeholder={t(amend ? "commit.amendPlaceholder" : "commit.placeholder")}
          aria-label={t("commit.messageLabel")}
          aria-keyshortcuts={toAriaKeyShortcuts(COMMIT_SHORTCUT)}
          aria-busy={ai.generating || undefined}
          className={cn(
            "max-h-60 px-3 py-2.5",
            touch ? "text-base" : "text-sm",
            // One fixed line while collapsed; the base field grows with content.
            collapsed && "[field-sizing:fixed] min-h-0 py-1.5",
            collapsed && (touch ? "h-11" : "h-8")
          )}
          data-testid="commit-message"
          data-expanded={collapsed ? "false" : "true"}
        />
        {collapsed ? (
          aiControl && (
            <InputGroupAddon align="inline-end" className="self-start py-1">
              {aiControl}
            </InputGroupAddon>
          )
        ) : (
          <InputGroupAddon
            align="block-end"
            className="cursor-default justify-between gap-2 px-1.5 pt-0 pb-1.5"
          >
            <div className="flex min-w-0 items-center">{aiControl}</div>
            {!touch && (
              <span
                className="flex shrink-0 items-center gap-1 pr-1 text-[11px] font-normal text-muted-foreground/80"
                data-testid="commit-shortcut-hint"
              >
                <Kbd className="h-4 px-1 text-[10px]">{formatKeybinding(COMMIT_SHORTCUT)}</Kbd>
                {t("commit.shortcutHint")}
              </span>
            )}
          </InputGroupAddon>
        )}
      </InputGroup>
      {/* One control in two halves. Both share the primary look, and the
          chevron only dims (it stays usable: amend and sign-off live there)
          when the commit half is disabled, so the pair never reads as two
          unrelated buttons. */}
      <ButtonGroup className="w-full">
        <Button
          className={cn("min-w-0 flex-1 gap-1.5", touch && "h-11")}
          size="sm"
          disabled={!canCommit}
          onClick={() => doCommit()}
          data-testid="commit-button"
        >
          {committing ? <Spinner className="size-3.5" /> : <CheckIcon className="size-3.5" />}
          <span className="truncate">{commitLabel}</span>
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="sm"
              className={cn(
                "border-l border-primary-foreground/20 px-2",
                !canCommit && "opacity-50 hover:opacity-100",
                touch && "h-11 min-w-11"
              )}
              aria-label={t("commit.more")}
              data-testid="commit-more"
            >
              <ChevronDownIcon className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem
              disabled={!canCommit || !can("git_push")}
              onSelect={() => doCommit("push")}
              data-testid="commit-and-push"
            >
              <ArrowUpFromLineIcon className="size-3.5" />
              {t("commit.commitAndPush")}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={!canCommit || !can("git_sync")}
              onSelect={() => doCommit("sync")}
              data-testid="commit-and-sync"
            >
              <RefreshCwIcon className="size-3.5" />
              {t("commit.commitAndSync")}
            </DropdownMenuItem>
            {openPullRequest ? (
              <DropdownMenuItem
                disabled={!canCommit || amend || !can("git_push")}
                onSelect={() => doCommit("pull-request")}
                data-testid="commit-and-pull-request"
              >
                <GitPullRequestIcon className="size-3.5" />
                {t("commit.commitAndPullRequest")}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuSeparator />
            <DropdownMenuCheckboxItem
              checked={amend}
              disabled={!status.headOid}
              onCheckedChange={setAmend}
              data-testid="commit-amend-toggle"
            >
              {t("commit.amend")}
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem
              checked={signoff}
              onCheckedChange={(v) => setSignoff(Boolean(v))}
              data-testid="commit-signoff-toggle"
            >
              {t("commit.signoff")}
            </DropdownMenuCheckboxItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </ButtonGroup>
      <GitIdentityDialog
        open={identityRetry !== null}
        repoPath={identityRetry?.rootDir ?? rootDir}
        onOpenChange={(open) => {
          if (!open) setIdentityRetry(null)
        }}
        onSaved={() => {
          // The dialog closes on the saved identity; the commit reports itself.
          identityRetry?.run()
        }}
      />
    </div>
  )
}
