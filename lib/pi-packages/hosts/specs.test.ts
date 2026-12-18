import {
  agentPackageIdentity,
  agentPackageSourceKinds,
  agentPackageSourceProblem,
  cogpackAgentPackageFromHost,
  marketplaceSourceFromSpec,
  parseNpmPackageSpec,
} from "./specs"
import { EMPTY_CONTRIBUTIONS, type AgentHost, type HostPackage } from "./types"

function hostPkg(host: AgentHost, source: HostPackage["source"], extra: Partial<HostPackage> = {}) {
  return {
    host,
    key: `${host}:user:x`,
    id: "x",
    name: "x",
    version: "1.0.0",
    scope: "user",
    enabled: true,
    source,
    path: null,
    contributes: EMPTY_CONTRIBUTIONS,
    contextChars: 0,
    contextText: "",
    ...extra,
  } satisfies HostPackage
}

describe("parseNpmPackageSpec", () => {
  it.each([
    ["pkg", { name: "pkg" }],
    ["@scope/pkg@^1.2.0", { name: "@scope/pkg", version: "^1.2.0" }],
    ["opencode-wakatime@latest", { name: "opencode-wakatime", version: "latest" }],
  ])("parses %s", (spec, expected) => {
    expect(parseNpmPackageSpec(spec)).toEqual(expected)
  })

  it.each(["", "Bad-Case", "pkg@", "two words", "@scope", `${"a".repeat(215)}`])(
    "refuses %j",
    (spec) => {
      expect(parseNpmPackageSpec(spec)).toBeNull()
    }
  )
})

describe("agentPackageSourceProblem", () => {
  it("accepts each host's installer kinds", () => {
    expect(
      agentPackageSourceProblem("pi", { kind: "npm", spec: "npm:@aliou/pi-guardrails@0.17.0" })
    ).toBeNull()
    expect(
      agentPackageSourceProblem("pi", { kind: "git", spec: "git:github.com/a/b@v1" })
    ).toBeNull()
    expect(
      agentPackageSourceProblem("claude-code", {
        kind: "marketplace",
        spec: "review@acme",
        marketplace: "acme/plugins",
      })
    ).toBeNull()
    expect(
      agentPackageSourceProblem("codex", {
        kind: "marketplace",
        spec: "pdf@team",
        marketplace: "https://github.com/acme/plugins.git",
      })
    ).toBeNull()
    expect(
      agentPackageSourceProblem("gemini-cli", { kind: "git", spec: "https://github.com/acme/gcp" })
    ).toBeNull()
    expect(
      agentPackageSourceProblem("gemini-cli", { kind: "git", spec: "git@github.com:a/b.git" })
    ).toBeNull()
    expect(
      agentPackageSourceProblem("opencode", { kind: "npm", spec: "@acme/guard@1.0.0" })
    ).toBeNull()
    expect(agentPackageSourceKinds("cursor")).toEqual(["marketplace", "git"])
  })

  it.each([
    ["pi", { kind: "npm", spec: "pi-guardrails" }, "not a Pi npm spec"],
    ["pi", { kind: "npm", spec: "npm:Bad Name" }, "valid npm package"],
    ["pi", { kind: "git", spec: "./local/path" }, "not a Pi git spec"],
    ["pi", { kind: "git", spec: "git:nohost" }, "git host and repository"],
    ["pi", { kind: "marketplace", spec: "a@b" }, "not installable by pi"],
    ["claude-code", { kind: "npm", spec: "pkg" }, "not installable"],
    ["claude-code", { kind: "marketplace", spec: "no-marketplace" }, "<plugin>@<marketplace>"],
    [
      "claude-code",
      { kind: "marketplace", spec: "a@b", marketplace: "/Users/me/mkt" },
      "GitHub owner/repo",
    ],
    ["codex", { kind: "marketplace", spec: "a@b", marketplace: "./local" }, "GitHub owner/repo"],
    ["codex", { kind: "marketplace", spec: "a@b", marketplace: "acme/.." }, "GitHub owner/repo"],
    ["gemini-cli", { kind: "git", spec: "http://insecure/x" }, "https or ssh"],
    ["gemini-cli", { kind: "git", spec: "x", marketplace: "a/b" }, "non-marketplace"],
    ["opencode", { kind: "npm", spec: "./plugin.ts" }, "npm package spec"],
  ] as const)("refuses %s %j", (host, source, message) => {
    expect(agentPackageSourceProblem(host, source)).toContain(message)
  })
})

describe("agentPackageIdentity", () => {
  it("ignores versions for npm and Pi specs", () => {
    expect(agentPackageIdentity("opencode", { kind: "npm", spec: "x@1" })).toBe(
      agentPackageIdentity("opencode", { kind: "npm", spec: "x@2" })
    )
    expect(agentPackageIdentity("pi", { kind: "npm", spec: "npm:x@1" })).toBe("npm:x")
    expect(agentPackageIdentity("claude-code", { kind: "marketplace", spec: " a@b " })).toBe(
      "marketplace:a@b"
    )
  })
})

describe("cogpackAgentPackageFromHost", () => {
  it("converts portable sources", () => {
    expect(
      cogpackAgentPackageFromHost(
        hostPkg("claude-code", {
          kind: "marketplace",
          spec: "review@acme",
          marketplace: { kind: "github", spec: "acme/plugins" },
        })
      )
    ).toEqual({
      ok: true,
      entry: {
        host: "claude-code",
        name: "x",
        version: "1.0.0",
        scope: "user",
        source: { kind: "marketplace", spec: "review@acme", marketplace: "acme/plugins" },
        enabled: true,
      },
    })
    const release = cogpackAgentPackageFromHost(
      hostPkg(
        "gemini-cli",
        { kind: "github-release", spec: "https://github.com/acme/gcp", marketplace: null },
        { enabled: null, version: null }
      )
    )
    expect(release).toEqual({
      ok: true,
      entry: {
        host: "gemini-cli",
        name: "x",
        scope: "user",
        source: { kind: "git", spec: "https://github.com/acme/gcp" },
      },
    })
    expect(
      cogpackAgentPackageFromHost(
        hostPkg("pi", { kind: "npm", spec: "npm:pi-memory@0.4.2", marketplace: null })
      )
    ).toMatchObject({ ok: true })
  })

  it("explains why a package cannot travel", () => {
    expect(
      cogpackAgentPackageFromHost(
        hostPkg("cursor", { kind: "local", spec: "/x", marketplace: null })
      )
    ).toEqual({ ok: false, reason: "local-source" })
    expect(
      cogpackAgentPackageFromHost(
        hostPkg("gemini-cli", { kind: "unknown", spec: "", marketplace: null })
      )
    ).toEqual({ ok: false, reason: "unknown-source" })
    expect(
      cogpackAgentPackageFromHost(
        hostPkg("codex", {
          kind: "marketplace",
          spec: "p@dev",
          marketplace: { kind: "local", spec: "/dev/mkt" },
        })
      )
    ).toEqual({ ok: false, reason: "local-marketplace" })
    expect(
      cogpackAgentPackageFromHost(
        hostPkg("opencode", { kind: "git", spec: "https://x/y", marketplace: null })
      )
    ).toEqual({ ok: false, reason: "unsupported-source" })
    expect(
      cogpackAgentPackageFromHost(hostPkg("codex", { kind: "weird", spec: "x", marketplace: null }))
    ).toEqual({ ok: false, reason: "unsupported-source" })
  })

  it("names a marketplace by its form", () => {
    expect(marketplaceSourceFromSpec("acme/plugins")).toEqual({
      kind: "github",
      spec: "acme/plugins",
    })
    expect(marketplaceSourceFromSpec("https://g/x.git").kind).toBe("git")
    expect(marketplaceSourceFromSpec("../mkt").kind).toBe("git")
  })
})
