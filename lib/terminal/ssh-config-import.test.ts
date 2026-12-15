import {
  applySshConfigImport,
  parseSshConfig,
  planSshConfigImport,
  readSshConfigFile,
  type SshImportResolution,
} from "./ssh-config-import"
import type { SshHostProfile } from "./ssh-profiles"

function plan(text: string, existing: readonly SshHostProfile[] = []) {
  return planSshConfigImport(parseSshConfig(text), existing)
}

function apply(
  text: string,
  existing: readonly SshHostProfile[] = [],
  resolutions: Record<string, SshImportResolution> = {}
) {
  return applySshConfigImport(existing, plan(text, existing), resolutions)
}

describe("parseSshConfig", () => {
  it("matches repeated stars without compiling an unbounded regular expression", () => {
    const { entries } = parseSshConfig(
      "Host " + "*".repeat(20000) + "?d\n User deploy\nHost prod\n HostName node.test"
    )
    expect(entries[0]?.user).toBe("deploy")
  })
  it("reads the directives this app can hold", () => {
    const { entries } = parseSshConfig(`
Host prod
  HostName server.example.com
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
`)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      aliases: ["prod"],
      hostName: "server.example.com",
      user: "deploy",
      port: 2222,
      identityFile: "~/.ssh/id_ed25519",
    })
  })

  it("accepts key=value and key = value spellings and strips quotes and comments", () => {
    const { entries } = parseSshConfig(`
# a comment
Host prod
  HostName=server.example.com
  User = "deploy user"
  Port = 2222
`)
    expect(entries[0].hostName).toBe("server.example.com")
    expect(entries[0].user).toBe("deploy user")
    expect(entries[0].port).toBe(2222)
  })

  it("materializes every alias when a multi-host block has no shared HostName", () => {
    const { entries } = parseSshConfig(`
Host web1 web2
  User deploy
  Port 2202
`)
    expect(entries.map((entry) => entry.aliases)).toEqual([["web1"], ["web2"]])
    expect(entries[0]).toMatchObject({ user: "deploy", port: 2202 })
    expect(entries[1]).toMatchObject({ user: "deploy", port: 2202 })
  })

  it("keeps the first IdentityFile because this app holds exactly one", () => {
    const { entries } = parseSshConfig(`
Host prod
  IdentityFile ~/.ssh/first
  IdentityFile ~/.ssh/second
`)
    expect(entries[0].identityFile).toBe("~/.ssh/first")
  })

  it("parses both forward directions, with and without a bind address", () => {
    const { entries } = parseSshConfig(`
Host prod
  LocalForward 8080 db.internal:5432
  LocalForward 0.0.0.0:9090 cache:6379
  RemoteForward 9000 localhost:3000
`)
    expect(entries[0].localForwards).toEqual([
      { listenPort: 8080, destinationHost: "db.internal", destinationPort: 5432 },
      {
        bindAddress: "0.0.0.0",
        listenPort: 9090,
        destinationHost: "cache",
        destinationPort: 6379,
      },
    ])
    expect(entries[0].remoteForwards).toEqual([
      { listenPort: 9000, destinationHost: "localhost", destinationPort: 3000 },
    ])
  })

  it("understands bracketed IPv6 in a forward", () => {
    const { entries } = parseSshConfig(`
Host prod
  LocalForward [::1]:8080 [fd00::1]:5432
`)
    expect(entries[0].localForwards[0]).toEqual({
      bindAddress: "::1",
      listenPort: 8080,
      destinationHost: "fd00::1",
      destinationPort: 5432,
    })
  })

  it("reports a malformed forward instead of importing half of it", () => {
    const { entries, notices } = parseSshConfig(`
Host prod
  LocalForward 8080
`)
    expect(entries[0].localForwards).toEqual([])
    expect(notices).toContainEqual({ kind: "malformedForward", line: 3, subject: "8080" })
  })

  it("names a wildcard host rather than dropping it", () => {
    // `Host *` is where most people keep their real defaults, so importing the
    // file and saying nothing would be actively misleading.
    const { entries, notices } = parseSshConfig(`
Host *
  User deploy
`)
    expect(entries).toEqual([])
    expect(notices).toContainEqual({ kind: "wildcardHost", line: 2, subject: "*" })
  })

  it("keeps the literal aliases of a mixed Host line and names the patterns", () => {
    const { entries, notices } = parseSshConfig(`
Host prod prod-* !staging
  HostName server.example.com
`)
    expect(entries[0].aliases).toEqual(["prod"])
    expect(
      notices.filter((notice) => notice.kind === "wildcardHost").map((n) => n.subject)
    ).toEqual(["prod-*", "!staging"])
  })

  it("skips a Match block whole rather than attributing it to the previous host", () => {
    const { entries, notices } = parseSshConfig(`
Host prod
  HostName server.example.com
Match host bastion
  User root
  Port 2222
`)
    expect(entries).toHaveLength(1)
    // `User root` belongs to the Match, not to `prod`.
    expect(entries[0].user).toBeUndefined()
    expect(entries[0].port).toBeUndefined()
    expect(notices).toContainEqual({ kind: "matchBlock", line: 4, subject: "host bastion" })
  })

  it("reports Include rather than following it", () => {
    const { notices } = parseSshConfig("Include ~/.ssh/config.d/*\n")
    expect(notices).toContainEqual({ kind: "include", line: 1, subject: "~/.ssh/config.d/*" })
  })

  it("imports ProxyCommand and DynamicForward while still flagging ProxyCommand for review", () => {
    const { entries, notices } = parseSshConfig(`
Host prod
  HostName prod.internal
  User deploy
  ProxyCommand ssh gateway -W %h:%p
  DynamicForward 0.0.0.0:1080
`)
    expect(notices).toContainEqual({ kind: "proxyCommand", line: 5, subject: "prod" })
    expect(entries[0].proxyCommand).toBe("ssh gateway -W %h:%p")
    expect(entries[0].dynamicForwards).toEqual([{ bindAddress: "0.0.0.0", localPort: 1080 }])
    const applied = apply(`
Host prod
  HostName prod.internal
  User deploy
  ProxyCommand ssh gateway -W %h:%p
  DynamicForward 0.0.0.0:1080
`)
    expect(applied.profiles[0]).toMatchObject({
      proxyCommand: "ssh gateway -W %h:%p",
      dynamicForwards: [{ id: "dfwd-1", localPort: 1080, enabled: true }],
    })
  })

  it("notes an alias with no HostName without refusing it", () => {
    const { entries, notices } = parseSshConfig("Host prod\n  User deploy\n")
    expect(entries).toHaveLength(1)
    expect(notices).toContainEqual({ kind: "missingHostName", line: 1, subject: "prod" })
  })

  it("stays quiet about directives that are simply irrelevant here", () => {
    // This app's own TOFU store answers the host-key question; echoing
    // `StrictHostKeyChecking` back would bury the notices that matter.
    const { notices } = parseSshConfig(`
Host prod
  HostName server.example.com
  StrictHostKeyChecking yes
  Compression yes
  ForwardAgent yes
`)
    expect(notices).toEqual([])
  })

  it("names a directive it does not model", () => {
    const { notices } = parseSshConfig(`
Host prod
  HostName server.example.com
  CertificateFile ~/.ssh/id_ed25519-cert.pub
`)
    expect(notices).toContainEqual({
      kind: "unsupportedDirective",
      line: 4,
      subject: "certificatefile",
    })
  })

  it("applies OpenSSH first-match-wins across globals, wildcards, negated patterns, and duplicate blocks, and surfaces dropped keys and missing user (T09)", () => {
    const imported = plan(`
ServerAliveInterval 30

Host *.corp !bastion.corp
  User corp-user
  Port 2202
  IdentityFile ~/.ssh/id_corp

Host app.corp
  HostName 10.0.0.12
  IdentityFile ~/.ssh/id_app

Host app.corp
  Port 9999
  User ignored-second-user

Host bastion.corp
  HostName 10.0.0.1
  Port invalid-port

Host *.fallback
  User fallback-user

Host bastion.fallback
  HostName 10.0.0.2

Host nouser
  HostName 10.0.0.99
`)
    // Duplicate `Host app.corp` blocks merge into one entry; `*.corp` matched
    // earlier in the file so `User corp-user` and `Port 2202` win over later
    // blocks, while `IdentityFile` keeps `~/.ssh/id_corp` and flags the second key.
    const app = imported.entries.find((e) => e.name === "app.corp")!
    expect(imported.entries.filter((e) => e.name === "app.corp")).toHaveLength(1)
    expect(app).toMatchObject({
      host: "10.0.0.12",
      username: "corp-user",
      port: 2202,
      privateKeyPath: "~/.ssh/id_corp",
    })
    expect(app.adjustments).toContain("extraIdentityFilesDropped")
    expect(app.adjustments).not.toContain("missingUsername")

    // `!bastion.corp` excluded bastion from `*.corp`, so it did not inherit `corp-user`
    // or `2202`, and reported its malformed Port line + missing username.
    const bastion = imported.entries.find((e) => e.name === "bastion.corp")!
    expect(bastion).toMatchObject({
      host: "10.0.0.1",
      username: "",
      port: 22,
    })
    expect(bastion.adjustments).toContain("missingUsername")
    expect(imported.notices).toContainEqual(
      expect.objectContaining({ kind: "malformedPort", subject: "invalid-port" })
    )

    const fallbackHost = imported.entries.find((e) => e.name === "bastion.fallback")!
    expect(fallbackHost.username).toBe("fallback-user")

    // When a file has no User anywhere, `missingUsername` warns the user before import.
    const noUserPlan = plan("Host bare\n  HostName 10.0.0.5\n")
    expect(noUserPlan.entries[0]?.adjustments).toContain("missingUsername")
  })
})

describe("planSshConfigImport", () => {
  it("defaults a fresh alias to create and a matching one to overwrite", () => {
    const existing: SshHostProfile[] = [
      { id: "ssh-1", name: "prod", host: "old", port: 22, username: "old", authMethod: "password" },
    ]
    const { entries } = plan("Host prod\n  HostName new.example\nHost staging\n", existing)
    expect(entries[0]).toMatchObject({
      name: "prod",
      existingId: "ssh-1",
      defaultResolution: "overwrite",
    })
    expect(entries[1]).toMatchObject({ name: "staging", defaultResolution: "create" })
    expect(entries[1].existingId).toBeUndefined()
  })

  it("connects to the alias itself when the block gives no HostName", () => {
    const { entries } = plan("Host build-box\n  User ci\n")
    expect(entries[0]).toMatchObject({ name: "build-box", host: "build-box", username: "ci" })
  })

  it("imports a remote forward switched off and says so", () => {
    const { entries } = plan("Host prod\n  RemoteForward 9000 localhost:3000\n")
    expect(entries[0].remoteForwards[0].enabled).toBe(false)
    expect(entries[0].adjustments).toContain("remoteForwardDisabled")
  })

  it("narrows a wider bind address and reports the narrowing", () => {
    // Importing `0.0.0.0` as loopback without a word would quietly change what
    // the user's own config said the rule does.
    const { entries } = plan("Host prod\n  LocalForward 0.0.0.0:9090 cache:6379\n")
    expect(entries[0].localForwards[0]).toMatchObject({ localPort: 9090, enabled: true })
    expect(entries[0].adjustments).toContain("bindNarrowedToLoopback")
  })

  it("reports that only the first alias of a block survives", () => {
    const { entries } = plan("Host prod production\n  HostName server.example\n")
    expect(entries).toHaveLength(1)
    expect(entries[0].name).toBe("prod")
    expect(entries[0].adjustments).toContain("extraAliasesDropped")
  })

  it("links ProxyJump to an alias defined later in the file", () => {
    const { entries } = plan(`
Host prod
  HostName server.example
  ProxyJump bastion
Host bastion
  HostName jump.example
`)
    const prod = entries.find((entry) => entry.name === "prod")
    const bastion = entries.find((entry) => entry.name === "bastion")
    expect(prod?.jumpKey).toBe(bastion?.key)
    expect(bastion?.synthesized).toBe(false)
  })

  it("synthesizes a bastion for a ProxyJump with no Host block of its own", () => {
    const { entries } = plan(`
Host prod
  HostName server.example
  ProxyJump ci@jump.example:2222
`)
    const bastion = entries.find((entry) => entry.synthesized)
    expect(bastion).toMatchObject({
      name: "jump.example",
      host: "jump.example",
      username: "ci",
      port: 2222,
    })
    expect(entries.find((entry) => entry.name === "prod")?.jumpKey).toBe(bastion?.key)
  })

  it("chains a comma-separated ProxyJump outermost-first", () => {
    const { entries } = plan(`
Host prod
  HostName server.example
  ProxyJump outer.example,inner.example
`)
    const outer = entries.find((entry) => entry.name === "outer.example")
    const inner = entries.find((entry) => entry.name === "inner.example")
    const prod = entries.find((entry) => entry.name === "prod")
    // `a,b` means: reach b through a, then the target through b.
    expect(outer?.jumpKey).toBeUndefined()
    expect(inner?.jumpKey).toBe(outer?.key)
    expect(prod?.jumpKey).toBe(inner?.key)
  })

  it("resolves ProxyJump user@alias:port against the aliased Host block instead of literal alias", () => {
    const { entries } = plan(`
Host bastion
  HostName 10.0.0.1
  User ops
  IdentityFile ~/.ssh/id_ed25519
Host app
  HostName 10.0.0.2
  ProxyJump admin@bastion:2222
`)
    const app = entries.find((entry) => entry.name === "app")
    const jump = entries.find((entry) => entry.key === app?.jumpKey)
    expect(jump).toMatchObject({
      synthesized: true,
      host: "10.0.0.1",
      username: "admin",
      port: 2222,
      privateKeyPath: "~/.ssh/id_ed25519",
    })
  })

  it("warns when IdentityFile looks like a file-based RSA key", () => {
    const { entries } = plan(`
Host legacy
  HostName 10.0.0.5
  User ops
  IdentityFile ~/.ssh/id_rsa
`)
    expect(entries[0]?.adjustments).toContain("rsaKeyMayRequireAgentOrOpenSsh")
  })

  it("defaults a synthesized bastion that already exists to skip", () => {
    // The user has already configured that machine here; a hop invented from
    // a ProxyJump line should not overwrite their work.
    const existing: SshHostProfile[] = [
      {
        id: "ssh-9",
        name: "jump.example",
        host: "jump.example",
        port: 22,
        username: "ci",
        authMethod: "agent",
      },
    ]
    const { entries } = plan("Host prod\n  ProxyJump jump.example\n", existing)
    const bastion = entries.find((entry) => entry.synthesized)
    expect(bastion).toMatchObject({ existingId: "ssh-9", defaultResolution: "skip" })
  })
})

describe("applySshConfigImport", () => {
  it("adds new profiles without disturbing unrelated ones", () => {
    const existing: SshHostProfile[] = [
      { id: "ssh-1", name: "other", host: "o", port: 22, username: "u", authMethod: "agent" },
    ]
    const result = apply("Host prod\n  HostName server.example\n  User deploy\n", existing)
    expect(result.created).toBe(1)
    expect(result.replaced).toBe(0)
    expect(result.profiles).toHaveLength(2)
    expect(result.profiles.find((p) => p.name === "other")).toEqual(existing[0])
    expect(result.profiles.find((p) => p.name === "prod")).toMatchObject({
      host: "server.example",
      username: "deploy",
      authMethod: "agent",
      jumpHostId: null,
    })
  })

  it("picks key auth when the config named a key, and agent otherwise", () => {
    const withKey = apply("Host prod\n  IdentityFile ~/.ssh/id_ed25519\n")
    expect(withKey.profiles[0]).toMatchObject({
      authMethod: "privateKey",
      privateKeyPath: "~/.ssh/id_ed25519",
    })
    const withoutKey = apply("Host prod\n  HostName s.example\n")
    expect(withoutKey.profiles[0].authMethod).toBe("agent")
    expect(withoutKey.profiles[0].privateKeyPath).toBeUndefined()
  })

  it("keeps the keyring reference only when endpoint identity is unchanged", () => {
    const existing: SshHostProfile[] = [
      {
        id: "ssh-1",
        name: "prod",
        host: "same.example",
        port: 22,
        username: "deploy",
        authMethod: "password",
        credentialRef: "ssh-1",
      },
    ]
    const sameTarget = apply(
      "Host prod\n  HostName same.example\n  User deploy\n  LocalForward 8080 db:5432\n",
      existing
    )
    expect(sameTarget.replaced).toBe(1)
    expect(sameTarget.profiles[0]).toMatchObject({
      id: "ssh-1",
      host: "same.example",
      username: "deploy",
      authMethod: "password",
      credentialRef: "ssh-1",
    })

    const changedHost = apply("Host prod\n  HostName new.example\n  User deploy\n", existing)
    expect(changedHost.replaced).toBe(1)
    expect(changedHost.profiles[0]).toMatchObject({
      id: "ssh-1",
      host: "new.example",
      username: "deploy",
      authMethod: "agent",
    })
    expect(changedHost.profiles[0]?.credentialRef).toBeUndefined()
  })

  it("leaves a skipped entry exactly as it was", () => {
    const existing: SshHostProfile[] = [
      { id: "ssh-1", name: "prod", host: "old", port: 22, username: "old", authMethod: "agent" },
    ]
    const importPlan = plan("Host prod\n  HostName new.example\n", existing)
    const result = applySshConfigImport(existing, importPlan, {
      [importPlan.entries[0].key]: "skip",
    })
    expect(result).toMatchObject({ created: 0, replaced: 0 })
    expect(result.profiles).toEqual(existing)
  })

  it("wires a jump chain to real ids", () => {
    const result = apply(`
Host prod
  HostName server.example
  ProxyJump bastion
Host bastion
  HostName jump.example
`)
    const bastion = result.profiles.find((profile) => profile.name === "bastion")
    const prod = result.profiles.find((profile) => profile.name === "prod")
    expect(bastion).toBeDefined()
    expect(prod?.jumpHostId).toBe(bastion?.id)
    expect(bastion?.jumpHostId).toBeNull()
  })

  it("points a jump at the existing profile a skipped entry already matched", () => {
    const existing: SshHostProfile[] = [
      {
        id: "ssh-9",
        name: "bastion",
        host: "jump.example",
        port: 22,
        username: "ci",
        authMethod: "agent",
      },
    ]
    const importPlan = plan(
      "Host prod\n  HostName server.example\n  ProxyJump bastion\nHost bastion\n",
      existing
    )
    const bastionKey = importPlan.entries.find((entry) => entry.name === "bastion")!.key
    const result = applySshConfigImport(existing, importPlan, { [bastionKey]: "skip" })
    // Declining to change the bastion is not declining to route through it.
    expect(result.profiles.find((p) => p.name === "prod")?.jumpHostId).toBe("ssh-9")
    expect(result.droppedJumps).toEqual([])
  })

  it("reports a jump that could not be imported instead of silently going direct", () => {
    const importPlan = plan("Host prod\n  HostName server.example\n  ProxyJump jump.example\n")
    const bastionKey = importPlan.entries.find((entry) => entry.synthesized)!.key
    const result = applySshConfigImport([], importPlan, { [bastionKey]: "skip" })
    // Connecting direct reaches a different machine than the config described,
    // so the caller has to be able to say so.
    expect(result.profiles.find((p) => p.name === "prod")?.jumpHostId).toBeNull()
    expect(result.droppedJumps).toEqual(["prod"])
  })

  it("mints ids that do not collide with saved profiles", () => {
    const existing: SshHostProfile[] = [
      { id: "ssh-1", name: "a", host: "a", port: 22, username: "u", authMethod: "agent" },
    ]
    const result = apply("Host b\nHost c\n", existing)
    const ids = result.profiles.map((profile) => profile.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toContain("ssh-1")
  })
})

describe("readSshConfigFile", () => {
  it("reads the file under the resolved home directory", async () => {
    const readTextFile = jest.fn(async () => "Host prod\n")
    const source = await readSshConfigFile({
      home: async () => "/Users/dev",
      exists: async () => true,
      readTextFile,
    })
    expect(source).toEqual({ kind: "found", path: "/Users/dev/.ssh/config", text: "Host prod\n" })
    expect(readTextFile).toHaveBeenCalledWith("/Users/dev/.ssh/config")
  })

  it("treats a missing file as absent rather than an error", async () => {
    // A machine that has never used ssh has no config, which is ordinary.
    await expect(
      readSshConfigFile({
        home: async () => "/Users/dev/",
        exists: async () => false,
        readTextFile: async () => "",
      })
    ).resolves.toEqual({ kind: "absent", path: "/Users/dev/.ssh/config" })
  })

  it("reports absent when the home directory cannot be resolved", async () => {
    await expect(
      readSshConfigFile({
        home: async () => null,
        exists: async () => true,
        readTextFile: async () => "",
      })
    ).resolves.toEqual({ kind: "absent", path: null })
  })

  it("lets an unreadable file surface as an error the user can act on", async () => {
    await expect(
      readSshConfigFile({
        home: async () => "/Users/dev",
        exists: async () => true,
        readTextFile: async () => {
          throw new Error("permission denied")
        },
      })
    ).rejects.toThrow("permission denied")
  })

  it("uses the narrow native reader when injected and returns absent off desktop", async () => {
    const readNative = jest.fn(async () => ({
      kind: "found" as const,
      path: "/Users/dev/.ssh/config",
      text: "Host box\n",
    }))
    await expect(readSshConfigFile({ readNative })).resolves.toEqual({
      kind: "found",
      path: "/Users/dev/.ssh/config",
      text: "Host box\n",
    })
    expect(readNative).toHaveBeenCalledTimes(1)

    await expect(readSshConfigFile({ isDesktop: () => false })).resolves.toEqual({
      kind: "absent",
      path: null,
    })
  })
})

describe("A22 / A23 regressions", () => {
  it("A22: expands OpenSSH %h/%n/%p/%r/%% tokens in HostName and IdentityFile", () => {
    const { entries } = plan(`
Host web
  HostName %n.internal.example
  User ops
  Port 2222
  IdentityFile ~/.ssh/%r-%h-%p-%%.key
`)
    const web = entries.find((entry) => entry.name === "web")
    expect(web?.host).toBe("web.internal.example")
    expect(web?.privateKeyPath).toBe("~/.ssh/ops-web.internal.example-2222-%.key")
  })

  it("A23: multi-hop ProxyJump sharing a bastion alias does not mutate the alias for other hosts", () => {
    const { entries } = plan(`
Host outer
  HostName outer.example
  User u1
Host shared
  HostName shared.example
  User u2
Host direct-via-shared
  HostName a.internal
  ProxyJump shared
Host chained-via-shared
  HostName b.internal
  ProxyJump outer,shared
`)
    const shared = entries.find((entry) => entry.name === "shared")
    const direct = entries.find((entry) => entry.name === "direct-via-shared")
    const chained = entries.find((entry) => entry.name === "chained-via-shared")
    expect(shared?.jumpKey).toBeUndefined()
    expect(direct?.jumpKey).toBe(shared?.key)
    const chainedHop = entries.find((entry) => entry.key === chained?.jumpKey)
    expect(chainedHop?.host).toBe("shared.example")
    expect(chainedHop?.jumpKey).toBe("alias:outer")
  })

  it("A22: preserves negated Host patterns, strips unquoted trailing # comments, and follows OpenSSH HostName/IdentityFile token rules", () => {
    const { entries } = plan(`
Host prod prod-alias # inline comment
  HostName %n.corp.example # trailing comment
  Port 2200 # ssh port
  IdentityFile ~/.ssh/id_%r_%h_%p_%%

Host * !prod
  User fallback-user
`)
    const prod = entries.find((entry) => entry.name === "prod")
    expect(prod?.host).toBe("prod.corp.example")
    expect(prod?.port).toBe(2200)
    // Negated `!prod` MUST exclude `prod` even though `prod-alias` didn't match `!prod`.
    expect(prod?.username).toBe("")
    // Without User, `%r` stays literal in IdentityFile instead of collapsing to empty.
    expect(prod?.privateKeyPath).toBe("~/.ssh/id_%r_prod.corp.example_2200_%")

    // HostName must NOT expand %p or %r (only %h, %n, %%).
    const { entries: entries2 } = plan(`
Host app
  HostName %h-%p-%r.example
  User deploy
  Port 2222
`)
    expect(entries2[0]?.host).toBe("app-%p-%r.example")

    // Quoted `#` inside a value is preserved while unquoted trailing `# comment` is stripped.
    const { entries: entries3 } = plan(`
Host quoted
  HostName 10.0.0.9 # inline comment
  ProxyCommand "ssh -W %h:%p user#1@bastion" # trailing comment
`)
    expect(entries3[0]?.host).toBe("10.0.0.9")
    expect(entries3[0]?.proxyCommand).toBe("ssh -W %h:%p user#1@bastion")
  })

  it("A23: resolves forward-declared ProxyJump without duplicating nodes and preserves proxyCommand on synthesized hops", () => {
    const { entries } = plan(`
Host app
  HostName 10.0.0.3
  ProxyJump jump1,jump2

Host jump2
  HostName 10.0.0.2
  ProxyJump jump1

Host jump1
  HostName 10.0.0.1
  ProxyCommand ssh -W %h:%p edge
`)
    const jump2 = entries.find((e) => e.name === "jump2")
    const app = entries.find((e) => e.name === "app")
    expect(jump2?.jumpKey).toBe("alias:jump1")
    // Because jump2's own ProxyJump was resolved first, app reuses jump2 directly.
    expect(app?.jumpKey).toBe(jump2?.key)
    expect(entries.filter((e) => e.synthesized)).toHaveLength(0)

    // Synthesized jump hop copies proxyCommand from its referenced alias.
    const { entries: entries2 } = plan(`
Host outer
  HostName 10.0.0.1
Host mid
  HostName 10.0.0.2
  ProxyCommand nc -X 5 %h %p
Host leaf
  HostName 10.0.0.3
  ProxyJump outer,mid
`)
    const leaf = entries2.find((e) => e.name === "leaf")
    const synth = entries2.find((e) => e.key === leaf?.jumpKey)
    expect(synth?.synthesized).toBe(true)
    expect(synth?.proxyCommand).toBe("nc -X 5 %h %p")
  })

  it("A08: drops saved credentialRef when import overwrite changes jumpHostId or proxyCommand", () => {
    const existing = [
      {
        id: "ssh-1",
        name: "app",
        host: "10.0.0.3",
        port: 22,
        username: "ops",
        authMethod: "password" as const,
        credentialRef: "ssh-1",
        jumpHostId: null,
        proxyCommand: "ssh -W %h:%p old-bastion",
      },
    ]
    const parsed = parseSshConfig(`
Host app
  HostName 10.0.0.3
  User ops
  ProxyCommand ssh -W %h:%p new-bastion
`)
    const planned = planSshConfigImport(parsed, existing)
    const applied = applySshConfigImport(
      existing,
      planned,
      Object.fromEntries(planned.entries.map((e) => [e.key, "overwrite" as const]))
    )
    expect(applied.profiles[0]?.proxyCommand).toBe("ssh -W %h:%p new-bastion")
    expect(applied.profiles[0]?.credentialRef).toBeUndefined()
  })
})
