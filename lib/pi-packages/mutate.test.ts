import { applyPiMutationToList, planPiMutation, setPiPackageAutoload, shellQuote } from "./mutate"

const AVAILABLE = { available: true, version: "0.84.1" }
const MISSING = { available: false }

describe("planPiMutation", () => {
  it("uses Pi's own CLI for a user-scope install", () => {
    expect(
      planPiMutation({ kind: "install", spec: "npm:a@1.0.0", scope: "user" }, AVAILABLE)
    ).toEqual({ strategy: "pi-cli", command: "pi install npm:a@1.0.0" })
  })

  /** `-l --approve` is required for non-interactive project scope; there is no `--global` flag. */
  it("adds -l --approve for project scope and nothing for user scope", () => {
    expect(
      planPiMutation({ kind: "install", spec: "npm:a", scope: "project" }, AVAILABLE).command
    ).toBe("pi install npm:a -l --approve")
    expect(
      planPiMutation({ kind: "install", spec: "npm:a", scope: "user" }, AVAILABLE).command
    ).toBe("pi install npm:a")
    expect(
      planPiMutation({ kind: "remove", spec: "npm:a", scope: "project" }, AVAILABLE).command
    ).toBe("pi remove npm:a -l --approve")
  })

  it("uses remove for uninstall", () => {
    expect(
      planPiMutation({ kind: "remove", spec: "npm:a", scope: "user" }, AVAILABLE).command
    ).toBe("pi remove npm:a")
  })

  /**
   * Pi 1.10.0 `pi update --extension` skips exact-pinned npm specs and rejects
   * `-l`. Moving a pinned npm spec uses `pi install`; unpinned/git/local specs
   * use `pi update --extension` (with `--approve`, never `-l`, for project scope).
   */
  it("upgrades pinned npm specs via install and updates unpinned/git specs via update --extension without -l", () => {
    expect(
      planPiMutation({ kind: "update", spec: "npm:a@2.0.0", scope: "user" }, AVAILABLE).command
    ).toBe("pi install npm:a@2.0.0")
    expect(
      planPiMutation({ kind: "update", spec: "npm:a@2.0.0", scope: "project" }, AVAILABLE).command
    ).toBe("pi install npm:a@2.0.0 -l --approve")

    const unpinnedUser = planPiMutation(
      { kind: "update", spec: "npm:a", scope: "user" },
      AVAILABLE
    ).command
    expect(unpinnedUser).toBe("pi update --extension npm:a")
    expect(unpinnedUser).not.toContain("--extensions")

    const projectGit = planPiMutation(
      { kind: "update", spec: "git:github.com/o/r", scope: "project" },
      AVAILABLE
    ).command
    expect(projectGit).toBe("pi update --extension git:github.com/o/r --approve")
    expect(projectGit).not.toContain(" -l")
  })

  it("passes --agent-dir only on Pi >= 1.7.0 (or unknown version) when agentDir is supplied", () => {
    expect(
      planPiMutation(
        { kind: "install", spec: "npm:a", scope: "user" },
        { available: true, version: "1.10.0" },
        undefined,
        { agentDir: "/custom/pi agent" }
      ).command
    ).toBe("pi --agent-dir '/custom/pi agent' install npm:a")
    // Older Pi (<1.7.0) predates `--agent-dir`; omit the flag rather than failing.
    expect(
      planPiMutation(
        { kind: "install", spec: "npm:a", scope: "user" },
        { available: true, version: "1.6.1" },
        undefined,
        { agentDir: "/custom/pi agent" }
      ).command
    ).toBe("pi install npm:a")
  })

  it("falls back to editing settings when Pi is not on PATH", () => {
    const plan = planPiMutation({ kind: "install", spec: "npm:a", scope: "user" }, MISSING)
    expect(plan.strategy).toBe("settings-edit")
    expect(plan.degradedReason).toBe("pi-unavailable")
    expect(plan.command).toBeUndefined()
  })
})

describe("shellQuote", () => {
  it("leaves an ordinary spec unquoted", () => {
    expect(shellQuote("npm:@aliou/pi-guardrails@0.17.0")).toBe("npm:@aliou/pi-guardrails@0.17.0")
  })

  it("quotes a path containing spaces", () => {
    expect(shellQuote("./my ext")).toBe("'./my ext'")
  })

  it("escapes an embedded single quote", () => {
    expect(shellQuote("./it's")).toBe(`'./it'\\''s'`)
  })

  it("quotes shell metacharacters", () => {
    expect(shellQuote("npm:a; rm -rf /")).toContain("'")
  })
})

describe("applyPiMutationToList", () => {
  it("appends a new package", () => {
    expect(
      applyPiMutationToList(["npm:a"], { kind: "install", spec: "npm:b", scope: "user" })
    ).toEqual(["npm:a", "npm:b"])
  })

  it("replaces in place when re-installing at a new pin, preserving order", () => {
    expect(
      applyPiMutationToList(["npm:a@1.0.0", "npm:b"], {
        kind: "install",
        spec: "npm:a@2.0.0",
        scope: "user",
      })
    ).toEqual(["npm:a@2.0.0", "npm:b"])
  })

  it("keeps an object entry's filters when bumping its pin", () => {
    expect(
      applyPiMutationToList([{ source: "npm:a@1.0.0", skills: [] }], {
        kind: "install",
        spec: "npm:a@2.0.0",
        scope: "user",
      })
    ).toEqual([{ source: "npm:a@2.0.0", skills: [] }])
  })

  it("removes by identity regardless of the installed pin", () => {
    expect(
      applyPiMutationToList(["npm:a@1.0.0", "npm:b"], {
        kind: "remove",
        spec: "npm:a@9.9.9",
        scope: "user",
      })
    ).toEqual(["npm:b"])
  })

  it("is a no-op removing something that is not installed", () => {
    expect(
      applyPiMutationToList(["npm:a"], { kind: "remove", spec: "npm:z", scope: "user" })
    ).toEqual(["npm:a"])
  })

  it("distinguishes local paths by their scope base dir", () => {
    const next = applyPiMutationToList(
      ["./ext"],
      {
        kind: "install",
        spec: "./ext",
        scope: "user",
      },
      "/home/u/.pi/agent"
    )
    expect(next).toHaveLength(1)
  })
})

describe("setPiPackageAutoload", () => {
  /** Pi has no `enabled` field — inert is `autoload: false`. */
  it("disables by writing autoload:false, matching what pi config writes", () => {
    expect(setPiPackageAutoload(["npm:a"], "npm:a", false)).toEqual([
      { source: "npm:a", autoload: false },
    ])
  })

  it("re-enables by removing the key rather than writing autoload:true", () => {
    expect(setPiPackageAutoload([{ source: "npm:a", autoload: false }], "npm:a", true)).toEqual([
      "npm:a",
    ])
  })

  it("keeps the object form when other filters are present", () => {
    expect(
      setPiPackageAutoload([{ source: "npm:a", autoload: false, skills: [] }], "npm:a", true)
    ).toEqual([{ source: "npm:a", skills: [] }])
  })

  it("matches by identity, so the pin does not have to be exact", () => {
    expect(setPiPackageAutoload(["npm:a@1.0.0"], "npm:a@2.0.0", false)).toEqual([
      { source: "npm:a@1.0.0", autoload: false },
    ])
  })

  it("leaves other packages untouched", () => {
    expect(setPiPackageAutoload(["npm:a", "npm:b"], "npm:a", false)).toEqual([
      { source: "npm:a", autoload: false },
      "npm:b",
    ])
  })
})
