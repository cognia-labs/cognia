/**
 * `/commit` controller — generate a Conventional Commit message from the staged
 * diff, confirm it, then create the commit.
 *
 * Clones the `/init` staged-draft pattern: generate text with a locked-down
 * headless turn, stash the draft in `TuiState`, open a `confirm` overlay whose
 * `onConfirmCommand` re-dispatches the apply verb. Git is driven by a direct argv
 * child process (not the agent's git tool) so the confirm-gate holds the exact
 * bytes and the sequence is deterministic; a plain `git commit` runs the repo's
 * husky hooks (pre-commit → lint-staged, commit-msg → commitlint) natively.
 *
 * Git safety (hard rules): never commit to `master`/`main` (the repo branches off
 * `master`), never `--no-verify`. On a hook/commitlint failure the commit was
 * never created — we surface stderr and stop; the user fixes and re-runs.
 *
 * CLI is English-only.
 */
import {
  DEFAULT_COAUTHOR_TRAILER,
  resolveGitWorkflowConfig,
  type ResolvedConfig,
} from "../../config/schema"
import { CLI_COMMIT_MESSAGE_PROMPT } from "@/lib/agent/prompts/cli-prompts"
import { resolvePrompt } from "@/lib/prompts/resolve"
import type { PromptResolutionContext } from "@/lib/prompts/types"
import { generateText } from "../../agent/generate-text"
import { primeCliPromptContext } from "../../agent/prompt-overrides"
import { errorMessage, gitRunnerOf, readCurrentBranch, type GitRunner } from "./shared"
import type { TuiAction } from "../state/types"

/** The default trailer generated commits end with (re-exported for tests /
 * callers; the active value comes from `config.git.coauthorTrailer`). */
export const COAUTHOR_TRAILER = DEFAULT_COAUTHOR_TRAILER

/** Cap the diff fed to the model — the message only needs the shape of the change. */
const MAX_DIFF_CHARS = 12_000

/** Lockfiles excluded from the LLM diff body so they never eat the 12KB budget (P54). */
const LOCKFILE_DIFF_EXCLUDES = [
  ":!pnpm-lock.yaml",
  ":!package-lock.json",
  ":!yarn.lock",
  ":!Cargo.lock",
  ":!bun.lock",
  ":!bun.lockb",
  ":!uv.lock",
  ":!poetry.lock",
]

export type CommitGit = GitRunner

export interface CommitDeps {
  dispatch: (action: TuiAction) => void
  cwd: string
  /** The verb: "" / "run" | "stage-all" | "apply" | "cancel". */
  action?: string
  /** Resolved config — required to drive the generation model. */
  config?: ResolvedConfig
  /** Config home (`~/.cognia`) for the generation turn's transcript. */
  home?: string
  /** Pending staged commit message (read by `apply`). */
  commitDraft?: { message: string }
  /** Argv git runner (defaults to the real one; faked in tests). `input` is
   * written to git's stdin. */
  runGit?: CommitGit
  /** Text generator (defaults to a locked-down headless turn; faked in tests). */
  generate?: (input: {
    prompt: string
    config: ResolvedConfig
    home?: string
    cwd: string
  }) => Promise<string>
}

export interface CommitPromptContext {
  diff: string
  changedFiles: string
  branch: string
}

/**
 * Build the commit-message prompt from the `developer.cli.commit-message` slot
 * (ADR-0236). Pure apart from reading the loaded override snapshot, so its
 * shape is unit-tested.
 */
export function buildCommitMessagePrompt(
  ctx: CommitPromptContext,
  context: PromptResolutionContext = {}
): string {
  const diff =
    ctx.diff.length > MAX_DIFF_CHARS
      ? `${ctx.diff.slice(0, MAX_DIFF_CHARS)}\n…(diff truncated)…`
      : ctx.diff
  return resolvePrompt(CLI_COMMIT_MESSAGE_PROMPT, {
    context,
    values: {
      branch: ctx.branch,
      changedFiles: ctx.changedFiles.trim() || "(none)",
      diff: diff.trim(),
    },
  }).text
}

/**
 * Append the configured co-author trailer with `git interpret-trailers`, so git's
 * own trailer rules decide. A trailer already in the message (key compared
 * case-insensitively) is not repeated; a different co-author the model wrote
 * stays, and the configured one follows it. The placement flags are explicit so
 * a user's `trailer.*` git config cannot change them. `trailer: null` (config
 * `coauthorTrailer: false`) returns the message unchanged, trailers included.
 */
export async function formatCommitMessage(
  raw: string,
  trailer: string | null,
  git: CommitGit,
  cwd: string
): Promise<{ message: string } | { error: string }> {
  const body = `${raw.trim()}\n`
  if (trailer === null) return { message: body }
  const res = await git(
    [
      "interpret-trailers",
      "--where",
      "end",
      "--if-exists",
      "addIfDifferent",
      "--if-missing",
      "add",
      "--trailer",
      trailer,
    ],
    cwd,
    body
  )
  if (res.code !== 0) {
    return {
      error: res.stderr.trim() || res.error || `git interpret-trailers exited with ${res.code}`,
    }
  }
  return { message: `${res.stdout.trimEnd()}\n` }
}

const generateOf = (deps: CommitDeps) => deps.generate ?? generateText

/** Generate the message, stage it, and open the confirm overlay. */
async function generateAndStage(deps: CommitDeps, branch: string): Promise<void> {
  if (!deps.config) {
    deps.dispatch({ type: "NOTICE", message: "/commit needs an active model config." })
    return
  }
  const git = gitRunnerOf(deps)
  const [statRes, diffRes, filesRes] = await Promise.all([
    git(["diff", "--cached", "--stat"], deps.cwd),
    git(["diff", "--cached", "--", ".", ...LOCKFILE_DIFF_EXCLUDES], deps.cwd),
    git(["diff", "--cached", "--name-only"], deps.cwd),
  ])
  const diffBody =
    statRes.code === 0 && statRes.stdout.trim()
      ? `${statRes.stdout.trim()}\n\n${diffRes.stdout}`
      : diffRes.stdout

  deps.dispatch({ type: "NOTICE", message: "Writing a commit message from the staged diff…" })
  const promptContext = await primeCliPromptContext(deps.cwd, deps.home)
  let raw: string
  try {
    raw = await generateOf(deps)({
      prompt: buildCommitMessagePrompt(
        {
          diff: diffBody,
          changedFiles: filesRes.stdout,
          branch,
        },
        promptContext
      ),
      config: deps.config,
      cwd: deps.cwd,
      ...(deps.home ? { home: deps.home } : {}),
    })
  } catch (err) {
    deps.dispatch({
      type: "NOTICE",
      message: `Commit-message generation failed: ${errorMessage(err)}`,
    })
    return
  }
  if (!raw.trim()) {
    deps.dispatch({ type: "NOTICE", message: "Model returned an empty commit message." })
    return
  }
  const formatted = await formatCommitMessage(
    raw,
    resolveGitWorkflowConfig(deps.config?.git).coauthorTrailer,
    git,
    deps.cwd
  )
  if ("error" in formatted) {
    deps.dispatch({
      type: "NOTICE",
      message: `Adding the co-author trailer failed: ${formatted.error}`,
    })
    return
  }
  const { message } = formatted
  deps.dispatch({ type: "SET_COMMIT_DRAFT", message })
  deps.dispatch({
    type: "OVERLAY_OPEN",
    overlay: {
      kind: "confirm",
      title: `Commit to ${branch}?`,
      body: message,
      format: "text",
      onConfirmCommand: "commit apply",
      onCancelCommand: "commit cancel",
    },
  })
}

/** Entry flow: branch guard → staged check → generate. */
async function runFlow(deps: CommitDeps): Promise<void> {
  const git = gitRunnerOf(deps)
  const cur = await readCurrentBranch(git, deps.cwd)
  if ("error" in cur) {
    deps.dispatch({ type: "NOTICE", message: cur.error })
    return
  }
  if (cur.branch === "HEAD") {
    deps.dispatch({
      type: "NOTICE",
      message:
        "Refusing to commit on a detached HEAD. Checkout or create a branch first (e.g. `git checkout -b feature/…`).",
    })
    return
  }
  const protectedBranches = resolveGitWorkflowConfig(deps.config?.git).protectedBranches
  if (protectedBranches.includes(cur.branch)) {
    deps.dispatch({
      type: "NOTICE",
      message: `Refusing to commit directly to "${cur.branch}". Create a feature branch first (e.g. \`git checkout -b feature/…\`).`,
    })
    return
  }
  // `git diff --cached --quiet` exits 0 when NOTHING is staged, 1 when there is.
  const staged = await git(["diff", "--cached", "--quiet"], deps.cwd)
  if (staged.code === 0) {
    // Check working tree before offering to stage — on a clean repo, offering
    // `git add -A` then re-entering `runFlow` created an infinite loop (P54).
    const status = await git(["status", "--porcelain"], deps.cwd)
    if (status.code === 0 && status.stdout.trim().length === 0) {
      deps.dispatch({
        type: "NOTICE",
        message: "Nothing to commit — working tree clean.",
      })
      return
    }
    deps.dispatch({
      type: "OVERLAY_OPEN",
      overlay: {
        kind: "confirm",
        title: "Nothing staged",
        body: "No staged changes. Stage all changes (`git add -A`) and commit?",
        format: "text",
        onConfirmCommand: "commit stage-all",
        onCancelCommand: "commit cancel",
      },
    })
    return
  }
  await generateAndStage(deps, cur.branch)
}

/** `stage-all`: `git add -A`, then re-enter the generate flow. */
async function runStageAll(deps: CommitDeps): Promise<void> {
  const git = gitRunnerOf(deps)
  const added = await git(["add", "-A"], deps.cwd)
  if (added.code !== 0) {
    deps.dispatch({
      type: "NOTICE",
      message: `git add failed: ${added.stderr.trim() || "unknown error"}`,
    })
    return
  }
  // Guard against a clean repo / ignored-only changes so we never loop back
  // into the "Nothing staged" confirm overlay (P54).
  const staged = await git(["diff", "--cached", "--quiet"], deps.cwd)
  if (staged.code === 0) {
    deps.dispatch({
      type: "NOTICE",
      message: "Nothing to commit — working tree clean.",
    })
    return
  }
  await runFlow(deps)
}

/** `apply`: create the commit with the staged draft (husky hooks run). */
async function runApply(deps: CommitDeps): Promise<void> {
  const draft = deps.commitDraft
  if (!draft) {
    deps.dispatch({ type: "NOTICE", message: "No pending commit to apply." })
    return
  }
  const git = gitRunnerOf(deps)
  const res = await git(["commit", "-m", draft.message], deps.cwd)
  deps.dispatch({ type: "CLEAR_COMMIT_DRAFT" })
  if (res.code !== 0) {
    const detail = (res.stderr.trim() || res.stdout.trim() || "git commit failed").slice(0, 2000)
    deps.dispatch({
      type: "NOTICE",
      message: `Commit rejected (the commit was NOT created — hooks/commitlint must pass, and --no-verify is never used):\n${detail}`,
    })
    return
  }
  deps.dispatch({
    type: "NOTICE",
    message: `Committed.\n${res.stdout.trim() || res.stderr.trim()}`,
  })
}

/** `cancel`: drop the pending draft (confirm-overlay Esc). */
function runCancel(deps: CommitDeps): void {
  if (deps.commitDraft) deps.dispatch({ type: "CLEAR_COMMIT_DRAFT" })
}

export async function runCommit(deps: CommitDeps): Promise<void> {
  const action = (deps.action ?? "").trim().toLowerCase()
  switch (action) {
    case "":
    case "run":
      return runFlow(deps)
    case "stage-all":
      return runStageAll(deps)
    case "apply":
      return runApply(deps)
    case "cancel":
      return runCancel(deps)
    default:
      deps.dispatch({ type: "NOTICE", message: `Unknown /commit action "${action}".` })
  }
}
