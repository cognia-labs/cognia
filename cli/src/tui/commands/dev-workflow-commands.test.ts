import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { DEV_WORKFLOW_COMMANDS } from "./dev-workflow-commands"
import { commitCommand } from "./commit-command"
import { prCommand } from "./pr-command"
import { stackCommand } from "./stack-command"
import { runRuntimeRequest } from "../runtime"
import { DEFAULT_RESOLVED_CONFIG } from "../../config/schema"
import type { CommandContext } from "./types"
import type { TuiAction } from "../state/types"

const ctx = (args: string): CommandContext => ({
  state: {} as CommandContext["state"],
  config: {} as CommandContext["config"],
  version: "0",
  args,
})

describe("DEV_WORKFLOW_COMMANDS", () => {
  it("registers review, commit, pr, stack, and fix", () => {
    expect(DEV_WORKFLOW_COMMANDS.map((c) => c.name).sort()).toEqual([
      "commit",
      "fix",
      "pr",
      "review",
      "stack",
    ])
  })
})

describe("commitCommand", () => {
  it("routes the root to the commit run action", () => {
    expect(commitCommand.handler!(ctx(""))).toMatchObject({
      kind: "runtime",
      runtime: { feature: "commit", action: "run" },
    })
  })
  it("exposes internal apply / stage-all / cancel subcommands", () => {
    const names = (commitCommand.subcommands ?? []).map((s) => s.name).sort()
    expect(names).toEqual(["apply", "cancel", "stage-all"])
    const apply = commitCommand.subcommands!.find((s) => s.name === "apply")!
    expect(apply.handler(ctx(""))).toMatchObject({
      runtime: { feature: "commit", action: "apply" },
    })
  })
})

describe("prCommand", () => {
  it("routes the root to the pr run action", () => {
    expect(prCommand.handler!(ctx(""))).toMatchObject({ runtime: { feature: "pr", action: "run" } })
  })
  it("exposes internal apply / cancel subcommands", () => {
    expect((prCommand.subcommands ?? []).map((s) => s.name).sort()).toEqual(["apply", "cancel"])
  })
})

describe("stackCommand", () => {
  it("routes the root to the list action", () => {
    // Listing is what someone means by a bare `/stack`; there is no verb that
    // mutates anything without being named.
    expect(stackCommand.handler!(ctx(""))).toMatchObject({
      kind: "runtime",
      runtime: { feature: "stack", action: "list" },
    })
  })

  it("exposes on / off / check / restack / push / continue / abort", () => {
    expect((stackCommand.subcommands ?? []).map((s) => s.name).sort()).toEqual([
      "abort",
      "check",
      "continue",
      "off",
      "on",
      "push",
      "restack",
    ])
  })

  it("routes every verb to its own action under the stack feature", () => {
    for (const sub of stackCommand.subcommands ?? []) {
      expect(sub.handler(ctx(""))).toMatchObject({
        runtime: { feature: "stack", action: sub.name },
      })
    }
  })
})

/**
 * `/stack continue` and `/stack abort` end to end: the descriptor's runtime
 * request goes through the same router the app uses, into the real controller,
 * which runs the real `git` against a repository stopped in a conflicting
 * rebase (the state a failed `/stack restack` leaves behind).
 */
describe("/stack continue and /stack abort against a real rebase", () => {
  // Git reads identity, editor and config from the environment; pin all of it
  // so the developer's own git setup (signing, hooks, editor) cannot leak in.
  //
  // Jest gives the test its own copy of `process.env`: a child spawned without
  // an explicit `env` sees the real environment, so every git call here passes
  // it on. The editor is pinned in the repository's own config instead, which
  // reaches every git process (see stopInConflictingRebase).
  const GIT_ENV: Record<string, string> = {
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Stack Test",
    GIT_AUTHOR_EMAIL: "stack@test.invalid",
    GIT_COMMITTER_NAME: "Stack Test",
    GIT_COMMITTER_EMAIL: "stack@test.invalid",
  }
  const CLEARED_GIT_ENV = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_EDITOR",
    "GIT_SEQUENCE_EDITOR",
  ]
  let savedEnv: Record<string, string | undefined>
  let repo: string

  beforeEach(() => {
    savedEnv = {}
    for (const key of [...Object.keys(GIT_ENV), ...CLEARED_GIT_ENV])
      savedEnv[key] = process.env[key]
    Object.assign(process.env, GIT_ENV)
    for (const key of CLEARED_GIT_ENV) delete process.env[key]
    repo = mkdtempSync(join(tmpdir(), "cognia-stack-rebase-"))
  })
  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(repo, { recursive: true, force: true })
  })

  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    })
  const commitFile = (content: string, message: string) => {
    writeFileSync(join(repo, "f.txt"), content)
    git("add", "f.txt")
    git("commit", "-q", "-m", message)
  }
  const rebaseInProgress = () =>
    existsSync(join(repo, ".git", "rebase-merge")) || existsSync(join(repo, ".git", "rebase-apply"))

  /** main and me/feature both rewrite the same line; rebasing stops on it. */
  function stopInConflictingRebase(): { featureTip: string } {
    git("init", "-q", "-b", "main")
    commitFile("base\n", "base")
    git("checkout", "-q", "-b", "me/feature")
    commitFile("feature\n", "feature")
    const featureTip = git("rev-parse", "HEAD").trim()
    git("checkout", "-q", "main")
    commitFile("main\n", "main")
    git("checkout", "-q", "me/feature")
    expect(() => git("rebase", "main")).toThrow()
    expect(rebaseInProgress()).toBe(true)
    // An editor that never returns: `git rebase --continue` opens the continued
    // commit's message, and under piped stdio the controller's git runner must
    // not start one (it would block until the 60 s exec timeout).
    git("config", "core.editor", "sleep 120;:")
    return { featureTip }
  }

  /** Run `/stack <verb>` the way the app does: descriptor → router → controller. */
  async function runStackVerb(verb: "continue" | "abort"): Promise<string[]> {
    const sub = stackCommand.subcommands!.find((s) => s.name === verb)!
    const effect = sub.handler(ctx(""))
    if (!effect || effect.kind !== "runtime")
      throw new Error(`/stack ${verb} is not a runtime verb`)
    const notices: string[] = []
    await runRuntimeRequest(effect.runtime, {
      dispatch: (action: TuiAction) => {
        if (action.type === "NOTICE") notices.push(action.message)
      },
      config: { ...DEFAULT_RESOLVED_CONFIG, cwd: repo },
      sessionId: "stack-test",
      signal: new AbortController().signal,
      home: join(repo, ".cognia-home"),
      roots: [repo],
      version: "0",
    })
    return notices
  }

  it("/stack abort abandons the rebase and puts the branch back where it was", async () => {
    const { featureTip } = stopInConflictingRebase()

    expect(await runStackVerb("abort")).toEqual(["git rebase --abort succeeded."])

    expect(rebaseInProgress()).toBe(false)
    expect(git("rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("me/feature")
    expect(git("rev-parse", "HEAD").trim()).toBe(featureTip)
    expect(readFileSync(join(repo, "f.txt"), "utf8")).toBe("feature\n")
  })

  it("/stack continue finishes the rebase once the conflict is resolved", async () => {
    const { featureTip } = stopInConflictingRebase()
    writeFileSync(join(repo, "f.txt"), "main and feature\n")
    git("add", "f.txt")

    expect(await runStackVerb("continue")).toEqual(["git rebase --continue succeeded."])

    expect(rebaseInProgress()).toBe(false)
    expect(git("rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("me/feature")
    // The layer was replayed onto main: a new commit, with main below it.
    expect(git("rev-parse", "HEAD").trim()).not.toBe(featureTip)
    expect(git("log", "--format=%s", "main..me/feature").trim()).toBe("feature")
    expect(() => git("merge-base", "--is-ancestor", "main", "me/feature")).not.toThrow()
    expect(readFileSync(join(repo, "f.txt"), "utf8")).toBe("main and feature\n")
  })

  it("/stack continue reports git's refusal and keeps the rebase while the conflict is unresolved", async () => {
    stopInConflictingRebase()

    const notices = await runStackVerb("continue")

    expect(notices).toHaveLength(1)
    // git's own explanation reaches the user, not just an exit code.
    expect(notices[0]).toMatch(/^git rebase --continue failed: f\.txt: needs merge/)
    expect(notices[0]).toContain("mark them as resolved using git add")
    // Nothing was thrown away: the user can still resolve and continue.
    expect(rebaseInProgress()).toBe(true)
  })

  it.each(["continue", "abort"] as const)(
    "/stack %s says so when no rebase is in progress",
    async (verb) => {
      git("init", "-q", "-b", "main")
      commitFile("base\n", "base")

      expect(await runStackVerb(verb)).toEqual([
        `git rebase --${verb} failed: fatal: no rebase in progress`,
      ])
    }
  )
})
