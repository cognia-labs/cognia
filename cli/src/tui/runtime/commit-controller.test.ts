/**
 * @jest-environment node
 */
import {
  runCommit,
  buildCommitMessagePrompt,
  formatCommitMessage,
  COAUTHOR_TRAILER,
  type CommitDeps,
} from "./commit-controller"
import { tmpdir } from "node:os"
import { runGit, type ExecResult } from "../../agent/run-git"
import type { TuiAction } from "../state/types"
import type { ResolvedConfig } from "../../config/schema"
import {
  __setPromptOverrideSnapshotForTests,
  buildPromptOverrideSnapshot,
} from "@/lib/prompts/snapshot"
import { __resetPromptVerdictsForTests } from "@/lib/prompts/resolve"
import type { PromptDefinitionV1, PromptScope } from "@/lib/prompts/types"
import { CLI_COMMIT_MESSAGE_PROMPT } from "@/lib/agent/prompts/cli-prompts"

const OK: ExecResult = { stdout: "", stderr: "", code: 0 }

interface GitState {
  branch?: string
  branchCode?: number
  stagedQuietCode?: number // 0 = nothing staged, 1 = staged
  statusOut?: string
  addCode?: number
  commit?: ExecResult
  /** Replaces the real `git interpret-trailers` run. */
  interpretTrailers?: ExecResult
}

/** The real git trailer engine, run outside any repository. */
const realGit = (args: string[], _cwd: string, input?: string) =>
  runGit(args, tmpdir(), undefined, input)

function makeGit(st: GitState) {
  return jest.fn(async (args: string[], cwd: string, input?: string): Promise<ExecResult> => {
    const s = args.join(" ")
    if (args[0] === "interpret-trailers") return st.interpretTrailers ?? realGit(args, cwd, input)
    if (s === "rev-parse --abbrev-ref HEAD")
      return { stdout: st.branch ?? "feature/x", stderr: "", code: st.branchCode ?? 0 }
    if (s === "diff --cached --quiet") return { ...OK, code: st.stagedQuietCode ?? 1 }
    if (s === "status --porcelain")
      return { stdout: st.statusOut ?? " M a.ts\n", stderr: "", code: 0 }
    if (s.startsWith("diff --cached")) return { stdout: "DIFF BODY", stderr: "", code: 0 }
    if (s === "diff --cached --name-only") return { stdout: "a.ts\nb.ts\n", stderr: "", code: 0 }
    if (s === "add -A") return { ...OK, code: st.addCode ?? 0 }
    if (args[0] === "commit")
      return st.commit ?? { stdout: "[feature/x abc123] feat: x", stderr: "", code: 0 }
    return OK
  })
}

function harness(over: Partial<CommitDeps> & { git?: GitState } = {}) {
  const actions: TuiAction[] = []
  const git = makeGit(over.git ?? {})
  const generate = jest.fn(async () => "feat(cli): add the thing\n\nBecause it was missing.")
  const deps: CommitDeps = {
    dispatch: (a) => actions.push(a),
    cwd: "/repo",
    config: { cwd: "/repo" } as ResolvedConfig,
    runGit: git,
    generate,
    ...over,
  }
  return { actions, git, generate, deps }
}

describe("buildCommitMessagePrompt", () => {
  it("frames a Conventional-Commit request with the diff and files", () => {
    const p = buildCommitMessagePrompt({ diff: "DIFF", changedFiles: "a.ts", branch: "feature/x" })
    expect(p).toContain("Conventional Commit")
    expect(p).toContain("feature/x")
    expect(p).toContain("a.ts")
    expect(p).toContain("DIFF")
    expect(p).toContain("72 characters or fewer")
  })
})

describe("formatCommitMessage", () => {
  const BOT = "Co-Authored-By: Bot <bot@example.com>"
  const format = async (raw: string, trailer: string | null) => {
    const out = await formatCommitMessage(raw, trailer, realGit, "/repo")
    if ("error" in out) throw new Error(out.error)
    return out.message
  }

  it("appends the Co-Authored-By trailer as its own paragraph", async () => {
    const out = await format("feat: x\n\nbody", COAUTHOR_TRAILER)
    expect(out).toBe(`feat: x\n\nbody\n\n${COAUTHOR_TRAILER}\n`)
  })

  it("does not double the default trailer when already present", async () => {
    const out = await format(`feat: x\n\n${COAUTHOR_TRAILER}`, COAUTHOR_TRAILER)
    expect(out.match(/Co-Authored-By/g)).toHaveLength(1)
  })

  // G01: the old check only recognised a Claude trailer, so a custom trailer the
  // model had already written came out twice.
  it("does not double a custom trailer already in the message", async () => {
    const out = await format(`feat: x\n\nbody\n\n${BOT}`, BOT)
    expect(out).toBe(`feat: x\n\nbody\n\n${BOT}\n`)
  })

  it("treats a trailer key that differs only in case as the same trailer", async () => {
    const out = await format("feat: x\n\nbody\n\nco-authored-by: Bot <bot@example.com>", BOT)
    expect(out.match(/co-authored-by/gi)).toHaveLength(1)
  })

  // G01: the old check skipped the configured trailer whenever any Claude
  // trailer was present, dropping the configured co-author.
  it("keeps a different co-author and adds the configured one after it", async () => {
    const other = "Co-Authored-By: Claude Sonnet <noreply@anthropic.com>"
    const out = await format(`feat: x\n\nbody\n\n${other}`, BOT)
    expect(out).toBe(`feat: x\n\nbody\n\n${other}\n${BOT}\n`)
  })

  it("adds the trailer to a subject-only message", async () => {
    expect(await format("feat: x", BOT)).toBe(`feat: x\n\n${BOT}\n`)
  })

  it("leaves the message and its existing trailers unchanged when disabled", async () => {
    const raw = `feat: x\n\nbody\n\n${BOT}\n`
    const git = jest.fn(realGit)
    const out = await formatCommitMessage(raw, null, git, "/repo")
    expect(out).toEqual({ message: raw })
    expect(git).not.toHaveBeenCalled()
  })

  it("reports a git failure instead of returning a message", async () => {
    const git = jest.fn(async () => ({ stdout: "", stderr: "fatal: bad trailer", code: 128 }))
    expect(await formatCommitMessage("feat: x", BOT, git, "/repo")).toEqual({
      error: "fatal: bad trailer",
    })
  })
})

describe("runCommit", () => {
  it("refuses to commit directly to master", async () => {
    const h = harness({ git: { branch: "master" } })
    await runCommit(h.deps)
    expect(h.generate).not.toHaveBeenCalled()
    expect(h.actions[0]).toMatchObject({ type: "NOTICE" })
    expect((h.actions[0] as { message: string }).message).toContain("Refusing to commit")
  })

  it("notices when not in a git repo", async () => {
    const h = harness({ git: { branchCode: 1 } })
    await runCommit(h.deps)
    expect((h.actions[0] as { message: string }).message).toContain("Not a git repository")
  })

  it("notices and does not loop on a clean working tree (P54)", async () => {
    const h = harness({ git: { stagedQuietCode: 0, statusOut: "" } })
    await runCommit(h.deps)
    expect(h.actions.find((a) => a.type === "OVERLAY_OPEN")).toBeUndefined()
    expect(h.actions[0]).toMatchObject({ type: "NOTICE" })
    expect((h.actions[0] as { message: string }).message).toContain("Nothing to commit")
  })

  it("refuses to commit on a detached HEAD (P54)", async () => {
    const h = harness({ git: { branch: "HEAD" } })
    await runCommit(h.deps)
    expect(h.actions[0]).toMatchObject({ type: "NOTICE" })
    expect((h.actions[0] as { message: string }).message).toContain("detached HEAD")
  })

  it("opens the stage-all confirm when nothing is staged", async () => {
    const h = harness({ git: { stagedQuietCode: 0 } })
    await runCommit(h.deps)
    const overlay = h.actions.find((a) => a.type === "OVERLAY_OPEN") as {
      overlay: { kind: string; onConfirmCommand: string }
    }
    expect(overlay.overlay).toMatchObject({ kind: "confirm", onConfirmCommand: "commit stage-all" })
    expect(h.generate).not.toHaveBeenCalled()
  })

  it("generates a message and stages it for confirmation", async () => {
    const h = harness({ git: { stagedQuietCode: 1 } })
    await runCommit(h.deps)
    expect(h.generate).toHaveBeenCalledTimes(1)
    const draft = h.actions.find((a) => a.type === "SET_COMMIT_DRAFT") as { message: string }
    expect(draft.message).toContain(COAUTHOR_TRAILER)
    const overlay = h.actions.find((a) => a.type === "OVERLAY_OPEN") as {
      overlay: { onConfirmCommand: string }
    }
    expect(overlay.overlay.onConfirmCommand).toBe("commit apply")
  })

  it("stage-all runs `git add -A` then generates", async () => {
    const h = harness({ action: "stage-all", git: { stagedQuietCode: 1 } })
    await runCommit(h.deps)
    expect(h.git).toHaveBeenCalledWith(["add", "-A"], "/repo")
    expect(h.generate).toHaveBeenCalledTimes(1)
  })

  it("apply commits with -m and never --no-verify, then clears the draft", async () => {
    const h = harness({ action: "apply", commitDraft: { message: "feat: x\n\nbody" } })
    await runCommit(h.deps)
    const commitCall = h.git.mock.calls.find((c) => c[0][0] === "commit")!
    expect(commitCall[0]).toEqual(["commit", "-m", "feat: x\n\nbody"])
    expect(commitCall[0]).not.toContain("--no-verify")
    expect(h.actions).toContainEqual({ type: "CLEAR_COMMIT_DRAFT" })
    expect(
      h.actions.some(
        (a) => a.type === "NOTICE" && /Committed/.test((a as { message: string }).message)
      )
    ).toBe(true)
  })

  it("apply surfaces a hook/commitlint rejection and never retries with --no-verify", async () => {
    const h = harness({
      action: "apply",
      commitDraft: { message: "bad" },
      git: { commit: { stdout: "", stderr: "subject may not be empty", code: 1 } },
    })
    await runCommit(h.deps)
    const notice = h.actions.find((a) => a.type === "NOTICE") as { message: string }
    expect(notice.message).toContain("Commit rejected")
    expect(notice.message).toContain("--no-verify is never used")
    // only one commit attempt — no bypass retry
    expect(h.git.mock.calls.filter((c) => c[0][0] === "commit")).toHaveLength(1)
    expect(h.actions).toContainEqual({ type: "CLEAR_COMMIT_DRAFT" })
  })

  it("notices when there is no active model config", async () => {
    const h = harness({ config: undefined, git: { stagedQuietCode: 1 } })
    await runCommit(h.deps)
    expect(
      h.actions.some(
        (a) => a.type === "NOTICE" && /model config/.test((a as { message: string }).message)
      )
    ).toBe(true)
    expect(h.generate).not.toHaveBeenCalled()
  })

  it("surfaces a generation failure", async () => {
    const h = harness({
      git: { stagedQuietCode: 1 },
      generate: async () => {
        throw new Error("nope")
      },
    })
    await runCommit(h.deps)
    expect(
      h.actions.some(
        (a) =>
          a.type === "NOTICE" && /generation failed: nope/.test((a as { message: string }).message)
      )
    ).toBe(true)
  })

  it("notices when the model returns an empty message", async () => {
    const h = harness({ git: { stagedQuietCode: 1 }, generate: async () => "   " })
    await runCommit(h.deps)
    expect(
      h.actions.some(
        (a) =>
          a.type === "NOTICE" && /empty commit message/.test((a as { message: string }).message)
      )
    ).toBe(true)
  })

  it("notices a failed `git add -A` during stage-all", async () => {
    const h = harness({ action: "stage-all", git: { addCode: 1 } })
    await runCommit(h.deps)
    expect((h.actions[0] as { message: string }).message).toContain("git add failed")
  })

  it("notices an unknown action", async () => {
    const h = harness({ action: "bogus" })
    await runCommit(h.deps)
    expect((h.actions[0] as { message: string }).message).toContain("Unknown /commit action")
  })

  it("apply notices when there is no pending draft", async () => {
    const h = harness({ action: "apply" })
    await runCommit(h.deps)
    expect((h.actions[0] as { message: string }).message).toContain("No pending commit")
  })

  it("cancel clears the pending draft", async () => {
    const h = harness({ action: "cancel", commitDraft: { message: "x" } })
    await runCommit(h.deps)
    expect(h.actions).toEqual([{ type: "CLEAR_COMMIT_DRAFT" }])
  })
})

describe("runCommit with config.git overrides", () => {
  it("refuses a branch listed in config.git.protectedBranches", async () => {
    const h = harness({
      git: { branch: "dev" },
      config: {
        cwd: "/repo",
        git: { protectedBranches: ["master", "main", "dev"] },
      } as ResolvedConfig,
    })
    await runCommit(h.deps)
    const notice = h.actions.find((a) => a.type === "NOTICE")
    expect(notice && "message" in notice && notice.message).toContain('"dev"')
    expect(h.generate).not.toHaveBeenCalled()
  })

  it("allows master when the user's protected list omits it", async () => {
    const h = harness({
      git: { branch: "master" },
      config: { cwd: "/repo", git: { protectedBranches: ["release"] } } as ResolvedConfig,
    })
    await runCommit(h.deps)
    expect(h.generate).toHaveBeenCalled()
  })

  it("omits the co-author trailer when coauthorTrailer is false", async () => {
    const h = harness({
      config: { cwd: "/repo", git: { coauthorTrailer: false } } as ResolvedConfig,
    })
    await runCommit(h.deps)
    const draft = h.actions.find((a) => a.type === "SET_COMMIT_DRAFT")
    expect(draft && "message" in draft && draft.message).not.toContain("Co-Authored-By")
  })

  it("does not duplicate a custom trailer the model already wrote", async () => {
    const trailer = "Co-Authored-By: Bot <bot@example.com>"
    const h = harness({
      config: { cwd: "/repo", git: { coauthorTrailer: trailer } } as ResolvedConfig,
      generate: jest.fn(async () => `feat(cli): add the thing\n\n${trailer}`),
    })
    await runCommit(h.deps)
    const draft = h.actions.find((a) => a.type === "SET_COMMIT_DRAFT")
    expect(draft && "message" in draft && draft.message).toBe(
      `feat(cli): add the thing\n\n${trailer}\n`
    )
  })

  it("stops with a notice when git cannot add the trailer", async () => {
    const h = harness({
      git: { interpretTrailers: { stdout: "", stderr: "fatal: boom", code: 128 } },
    })
    await runCommit(h.deps)
    expect(h.actions.some((a) => a.type === "SET_COMMIT_DRAFT")).toBe(false)
    expect(h.actions).toContainEqual({
      type: "NOTICE",
      message: "Adding the co-author trailer failed: fatal: boom",
    })
  })

  it("uses a custom trailer string when configured", async () => {
    const h = harness({
      config: {
        cwd: "/repo",
        git: { coauthorTrailer: "Co-Authored-By: Bot <bot@example.com>" },
      } as ResolvedConfig,
    })
    await runCommit(h.deps)
    const draft = h.actions.find((a) => a.type === "SET_COMMIT_DRAFT")
    expect(draft && "message" in draft && draft.message).toContain(
      "Co-Authored-By: Bot <bot@example.com>"
    )
  })
})

describe("formatCommitMessage with a configured trailer", () => {
  it("appends nothing when trailer is null", async () => {
    expect(await formatCommitMessage("feat: x", null, realGit, "/repo")).toEqual({
      message: "feat: x\n",
    })
  })

  it("appends a custom trailer", async () => {
    expect(
      await formatCommitMessage("feat: x", "Signed-off-by: A <a@b.c>", realGit, "/repo")
    ).toEqual({ message: "feat: x\n\nSigned-off-by: A <a@b.c>\n" })
  })
})

function publishOverride(
  def: PromptDefinitionV1,
  body: string,
  revisionId: string,
  scope: PromptScope = "account",
  targetId = ""
): void {
  __setPromptOverrideSnapshotForTests(
    buildPromptOverrideSnapshot("test-db", [
      {
        bindingId: `pob-${revisionId}`,
        promptId: def.id,
        scope,
        targetId,
        revisionId,
        body,
        contractVersion: def.contractVersion,
      },
    ])
  )
}

describe("commit-message Prompt Center override", () => {
  afterEach(() => {
    __setPromptOverrideSnapshotForTests(null)
    __resetPromptVerdictsForTests()
  })

  it("renders a published workspace override with the staged diff", () => {
    publishOverride(
      CLI_COMMIT_MESSAGE_PROMPT,
      "Gitmoji commit for {{branch}}:\n{{diff}}",
      "por-commit-1",
      "workspace",
      "ws-1"
    )
    const ctx = { diff: " +a \n", changedFiles: "a.ts", branch: "feat/x" }
    expect(buildCommitMessagePrompt(ctx, { workspaceId: "ws-1" })).toBe(
      "Gitmoji commit for feat/x:\n+a"
    )
    expect(buildCommitMessagePrompt(ctx)).toContain("Write a Conventional Commit message")
  })
})
