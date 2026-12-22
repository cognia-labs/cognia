import type { CogpackManifest } from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import {
  COGPACK_MAX_AGENT_PACKAGES,
  cogpackAgentPackages,
  cogpackFilename,
  cogpackSignaturePayload,
  embeddedRelativePath,
  isAgentOnlyCogpack,
  validateCogpackManifest,
} from "./manifest"

const SHA = "0123456789abcdef0123456789abcdef01234567"
const HASH = "a".repeat(64)

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: "cognia.cogpack",
    id: "deep-writer",
    version: "1.0.0",
    name: "Deep writer",
    compatibility: { minHostVersion: "0.1.0" },
    members: [
      {
        id: "cognia-pdf",
        name: "PDF",
        version: "0.1.0",
        optional: false,
        source: { kind: "builtin" },
      },
    ],
    ...overrides,
  }
}

function member(source: unknown, extra: Record<string, unknown> = {}) {
  return { id: "tools", name: "Tools", version: "1.2.0", optional: true, source, ...extra }
}

describe("validateCogpackManifest", () => {
  it("accepts every supported source kind", () => {
    const parsed = validateCogpackManifest(
      manifest({
        members: [
          { id: "a", name: "A", version: "1.0.0", optional: false, source: { kind: "builtin" } },
          member({ kind: "github", owner: "acme", repo: "tools", subdir: "./pkg", commit: SHA }),
          { ...member({ kind: "git", url: "https://git.example/x.git", commit: SHA }), id: "g" },
          {
            ...member({
              kind: "registry",
              registryUrl: "https://plugins.cognia.app/api/v1",
              version: "1.2.0",
              checksum: "c",
            }),
            id: "r",
          },
          {
            ...member({ kind: "url", bundleUrl: "https://x.example/a.zip", sha256: HASH }),
            id: "u",
          },
          {
            ...member({
              kind: "openvsx",
              namespace: "acme",
              name: "x.y",
              version: "1.2.0",
              sha256: HASH,
            }),
            id: "acme-x-y",
          },
          {
            ...member({
              kind: "embedded",
              root: "plugins/e",
              files: [{ path: "plugins/e/plugin.json", sha256: HASH, size: 2 }],
            }),
            id: "e",
          },
        ],
      })
    )
    expect(parsed.members.map((m) => m.source.kind)).toEqual([
      "builtin",
      "github",
      "git",
      "registry",
      "url",
      "openvsx",
      "embedded",
    ])
    // Paths are normalized, so what is signed is what is verified.
    expect(parsed.members[1].source).toMatchObject({ subdir: "pkg" })
  })

  it.each([
    [{ schemaVersion: 3 }, "schemaVersion"],
    [{ schemaVersion: "2" }, "schemaVersion"],
    [{ kind: "cognia.template" }, "kind"],
    [{ id: "has space" }, "id must be"],
    [{ version: "1" }, "version must be SemVer"],
    [{ name: "" }, "name must be"],
    [{ compatibility: {} }, "compatibility.minHostVersion"],
    [{ members: [] }, "members must not be empty"],
  ])("refuses %j", (overrides, message) => {
    expect(() => validateCogpackManifest(manifest(overrides))).toThrow(message)
  })

  it.each([
    [member({ kind: "github", owner: "acme", repo: "t", commit: "main" }), "full lowercase commit"],
    [member({ kind: "git", url: "http://insecure/x.git", commit: SHA }), "must use https"],
    [member({ kind: "url", bundleUrl: "https://x/a.zip", sha256: "short" }), "sha256 hex"],
    [member({ kind: "embedded", root: "plugins/other", files: [] }), "root must be plugins/tools"],
    [
      member({
        kind: "embedded",
        root: "plugins/tools",
        files: [{ path: "plugins/tools/index.js", sha256: HASH }],
      }),
      "must include plugins/tools/plugin.json",
    ],
    [
      member({
        kind: "embedded",
        root: "plugins/tools",
        files: [{ path: "plugins/elsewhere/plugin.json", sha256: HASH }],
      }),
      "must be inside plugins/tools/",
    ],
    [
      member({ kind: "registry", registryUrl: "https://r.example/api", version: "2.0.0" }),
      "source.version 2.0.0 is not the member's version 1.2.0",
    ],
    [
      member({ kind: "openvsx", namespace: "acme", name: "x", version: "3.0.0", sha256: HASH }),
      "source.version 3.0.0 is not the member's version 1.2.0",
    ],
    [member({ kind: "ftp" }), "is not supported"],
    [{ ...member({ kind: "builtin" }), id: "Bad Id" }, "not a valid plugin id"],
    [{ ...member({ kind: "builtin" }), optional: "yes" }, "optional must be a boolean"],
    [
      member({ kind: "builtin" }, { config: { token: "x" }, secretFields: ["token"] }),
      "carries the secret field token",
    ],
    [member({ kind: "builtin" }, { secretFields: ["a", "a"] }), "repeats a field"],
  ])("refuses a bad member %#", (bad, message) => {
    expect(() => validateCogpackManifest(manifest({ members: [bad] }))).toThrow(message)
  })

  it("refuses duplicate members and an unknown signature algorithm", () => {
    const one = member({ kind: "builtin" })
    expect(() => validateCogpackManifest(manifest({ members: [one, one] }))).toThrow(
      "lists tools twice"
    )
    expect(() => validateCogpackManifest(manifest({ signature: { algorithm: "rsa" } }))).toThrow(
      "ed25519"
    )
  })

  it("drops unknown fields rather than passing them through", () => {
    const parsed = validateCogpackManifest(manifest({ extra: "x" })) as unknown as Record<
      string,
      unknown
    >
    expect(parsed).not.toHaveProperty("extra")
  })
})

const PI_GUARDRAILS = "npm:@aliou/pi-guardrails@0.17.0"

function agentPackage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    host: "pi",
    name: "@aliou/pi-guardrails",
    version: "0.17.0",
    scope: "user",
    source: { kind: "npm", spec: PI_GUARDRAILS },
    enabled: true,
    ...overrides,
  }
}

describe("validateCogpackManifest agent packages (schema 2)", () => {
  it("reads a schema 1 file unchanged, with no agent packages", () => {
    const parsed = validateCogpackManifest(manifest())
    expect(parsed.schemaVersion).toBe(1)
    expect(parsed).not.toHaveProperty("agentPackages")
    expect(cogpackAgentPackages(parsed)).toEqual([])
  })

  it("keeps a schema 1 signature payload byte-identical", () => {
    const raw = manifest()
    const parsed = validateCogpackManifest(raw)
    // What was signed is exactly the raw manifest without `signature`.
    expect(new TextDecoder().decode(cogpackSignaturePayload(parsed))).toBe(
      new TextDecoder().decode(
        cogpackSignaturePayload(raw as unknown as Parameters<typeof cogpackSignaturePayload>[0])
      )
    )
  })

  it("refuses agent packages in a schema 1 file", () => {
    expect(() => validateCogpackManifest(manifest({ agentPackages: [] }))).toThrow(
      "agentPackages needs schemaVersion 2"
    )
  })

  it("reads every host's installable sources", () => {
    const parsed = validateCogpackManifest(
      manifest({
        schemaVersion: 2,
        agentPackages: [
          agentPackage(),
          agentPackage({
            host: "pi",
            name: "repo",
            scope: "project",
            source: { kind: "git", spec: "git:github.com/acme/pi-ext@v1" },
            enabled: undefined,
            version: undefined,
          }),
          agentPackage({
            host: "claude-code",
            name: "review",
            source: { kind: "marketplace", spec: "review@acme", marketplace: "acme/plugins" },
          }),
          agentPackage({
            host: "codex",
            name: "pdf",
            source: { kind: "marketplace", spec: "pdf@openai-curated" },
          }),
          agentPackage({
            host: "gemini-cli",
            name: "gcp",
            source: { kind: "git", spec: "https://github.com/acme/gcp" },
          }),
          agentPackage({
            host: "opencode",
            name: "opencode-wakatime",
            source: { kind: "npm", spec: "opencode-wakatime@1.2.0" },
          }),
          agentPackage({
            host: "cursor",
            name: "style",
            source: { kind: "marketplace", spec: "style@cursor" },
            extra: "dropped",
          }),
        ],
      })
    )
    expect(parsed.schemaVersion).toBe(2)
    const packages = cogpackAgentPackages(parsed)
    expect(packages.map((p) => p.host)).toEqual([
      "pi",
      "pi",
      "claude-code",
      "codex",
      "gemini-cli",
      "opencode",
      "cursor",
    ])
    expect(packages[1]).toEqual({
      host: "pi",
      name: "repo",
      scope: "project",
      source: { kind: "git", spec: "git:github.com/acme/pi-ext@v1" },
    })
    expect(packages[2].source.marketplace).toBe("acme/plugins")
    expect(packages[6]).not.toHaveProperty("extra")
  })

  it("requires the array in schema 2, even when empty", () => {
    expect(
      validateCogpackManifest(manifest({ schemaVersion: 2, agentPackages: [] })).agentPackages
    ).toEqual([])
    expect(() => validateCogpackManifest(manifest({ schemaVersion: 2 }))).toThrow(
      "agentPackages must be an array"
    )
  })

  it.each([
    [agentPackage({ host: "vim" }), "host must be one of"],
    [agentPackage({ name: "" }), "name must be"],
    [agentPackage({ scope: "global" }), "scope must be user or project"],
    [agentPackage({ source: "npm:x" }), "source must be an object"],
    [agentPackage({ source: { kind: "local", spec: "/x" } }), "source.kind must be one of"],
    [agentPackage({ source: { kind: "npm", spec: "pi-guardrails" } }), "not a Pi npm spec"],
    [
      agentPackage({ host: "claude-code", source: { kind: "npm", spec: "x" } }),
      "not installable by claude-code",
    ],
    [
      agentPackage({ host: "gemini-cli", source: { kind: "git", spec: "/Users/me/ext" } }),
      "https or ssh",
    ],
    [
      agentPackage({
        host: "codex",
        source: { kind: "marketplace", spec: "a@b", marketplace: "./local" },
      }),
      "GitHub owner/repo",
    ],
    [agentPackage({ enabled: "yes" }), "enabled must be a boolean"],
  ])("refuses a bad agent package %#", (bad, message) => {
    expect(() =>
      validateCogpackManifest(manifest({ schemaVersion: 2, agentPackages: [bad] }))
    ).toThrow(message)
  })

  it("refuses duplicates by identity and too many entries", () => {
    expect(() =>
      validateCogpackManifest(
        manifest({
          schemaVersion: 2,
          agentPackages: [
            agentPackage(),
            agentPackage({ source: { kind: "npm", spec: "npm:@aliou/pi-guardrails@0.18.0" } }),
          ],
        })
      )
    ).toThrow("lists pi")
    // The same package in two scopes is two entries.
    expect(
      validateCogpackManifest(
        manifest({
          schemaVersion: 2,
          agentPackages: [agentPackage(), agentPackage({ scope: "project" })],
        })
      ).agentPackages
    ).toHaveLength(2)
    const many = Array.from({ length: COGPACK_MAX_AGENT_PACKAGES + 1 }, (_, i) =>
      agentPackage({ source: { kind: "npm", spec: `npm:pkg-${i}` } })
    )
    expect(() =>
      validateCogpackManifest(manifest({ schemaVersion: 2, agentPackages: many }))
    ).toThrow(`agentPackages exceeds ${COGPACK_MAX_AGENT_PACKAGES}`)
  })

  it("accepts a schema 2 cogpack that carries only agent packages", () => {
    const parsed = validateCogpackManifest(
      manifest({ schemaVersion: 2, members: [], agentPackages: [agentPackage()] })
    )
    expect(parsed.members).toEqual([])
    expect(parsed.agentPackages).toHaveLength(1)
    expect(isAgentOnlyCogpack(parsed)).toBe(true)
    expect(isAgentOnlyCogpack(validateCogpackManifest(manifest()))).toBe(false)
  })

  it("refuses an empty cogpack in either schema", () => {
    expect(() =>
      validateCogpackManifest(manifest({ schemaVersion: 2, members: [], agentPackages: [] }))
    ).toThrow("must carry plugins, agent packages or both")
    expect(() => validateCogpackManifest(manifest({ members: [] }))).toThrow(
      "members must not be empty"
    )
    expect(() =>
      validateCogpackManifest(manifest({ schemaVersion: 2, members: "x", agentPackages: [] }))
    ).toThrow("members must be an array")
  })
})

describe("helpers", () => {
  it("signs the canonical manifest without the signature", () => {
    const base = validateCogpackManifest(manifest()) as CogpackManifest
    const signed: CogpackManifest = {
      ...base,
      signature: { algorithm: "ed25519", publisher: "p", publicKey: "k", signature: "s" },
    }
    expect(cogpackSignaturePayload(signed)).toEqual(cogpackSignaturePayload(base))
  })

  it("builds a safe file name and relative embedded paths", () => {
    expect(cogpackFilename({ id: "deep/writer", version: "1.0.0+b" })).toBe(
      "deep_writer-1.0.0_b.cogpack"
    )
    expect(embeddedRelativePath("plugins/x", "plugins/x/dist/a.js")).toBe("dist/a.js")
    expect(() => embeddedRelativePath("plugins/x", "plugins/y/a.js")).toThrow("not inside")
  })
})
