/** @jest-environment jsdom */
import "fake-indexeddb/auto"

import { ACCOUNT_REGISTRY_DB_NAME, CogniaAccountRegistryDB } from "@/lib/accounts/account-db"

import { subscribeAccountScopeChanged } from "@/lib/accounts/active-account-id"
import { completeSignIn, completeSignOut, readSignedInPerson } from "./complete-sign-in"
import { ACCOUNT_BIND_PERSON_COMMAND, ACCOUNT_UNBIND_PERSON_COMMAND } from "./host-person"
import { UserBindingError, UserBindingRegistry } from "./user-binding"
import type { IdentityProjectionWriter, SignedInIdentity } from "./sign-in"

import type { LogtoSession } from "@/lib/logto/client"

const ISSUER = "https://logto.example.com/oidc"

function token(payload: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`
}

function session(access: Record<string, unknown> = {}): LogtoSession {
  return {
    issuer: ISSUER,
    clientId: "app_1",
    resource: "https://api.cognia.local",
    accessToken: token({ iss: ISSUER, sub: "logto_ada", ...access }),
    scopes: [],
  }
}

async function freshRegistry(name: string) {
  const dbName = `${ACCOUNT_REGISTRY_DB_NAME}-complete-${name.replace(/[^a-z0-9_-]/gi, "-")}`
  await new CogniaAccountRegistryDB(dbName).delete()
  return new UserBindingRegistry(new CogniaAccountRegistryDB(dbName))
}

function collector() {
  const seen: SignedInIdentity[] = []
  const projection: IdentityProjectionWriter = {
    upsert: async (identity) => {
      seen.push(identity)
    },
  }
  return { seen, projection }
}

describe("completeSignIn", () => {
  it("lets a compound organization change defer the scope event until its final commit", async () => {
    const deps = {
      localAccountId: "acct_a",
      registry: await freshRegistry("deferred"),
      projection: collector().projection,
      host: { isDesktop: () => false },
    }
    const listener = jest.fn()
    const unsubscribe = subscribeAccountScopeChanged(listener)
    try {
      await completeSignIn(session(), { ...deps, deferScopeNotification: true })
      expect(listener).not.toHaveBeenCalled()
      await completeSignIn(session(), deps)
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
    }
  })

  it("binds, projects, and mirrors to the host in that order", async () => {
    const registry = await freshRegistry("happy")
    const { seen, projection } = collector()
    const invokeFn = jest.fn().mockResolvedValue(undefined)
    const signedIn = session({ organization_id: "org_tenant_1" })

    const identity = await completeSignIn(signedIn, {
      localAccountId: "acct_alpha",
      registry,
      projection,
      host: { invokeFn, isDesktop: () => true },
    })

    expect(await registry.get("acct_alpha")).toMatchObject({ userId: identity.user.id })
    expect(seen).toHaveLength(1)
    // A first sign-in binds the derived ids, so the host gets them as the
    // verifiable pair and no aliases.
    expect(invokeFn).toHaveBeenCalledWith(ACCOUNT_BIND_PERSON_COMMAND, {
      localAccountId: "acct_alpha",
      accessToken: signedIn.accessToken,
      userId: identity.user.id,
      orgId: identity.org!.id,
      canonicalUserId: null,
      canonicalOrgId: null,
    })
  })

  it("mirrors an official-account person under the subject the issuer minted", async () => {
    const registry = await freshRegistry("official")
    const invokeFn = jest.fn().mockResolvedValue(undefined)
    const sub = "usr_0123456789abcdef0123456789abcdef"
    const issuer = "https://id.cognia.cn/api/auth"
    const official: LogtoSession = {
      ...session(),
      issuer,
      issuerKind: "oidc",
      accessToken: token({ iss: issuer, sub }),
    }

    const identity = await completeSignIn(official, {
      localAccountId: "acct_official",
      registry,
      projection: collector().projection,
      host: { invokeFn, isDesktop: () => true },
    })

    expect(identity.user.id).toBe(sub)
    expect(invokeFn).toHaveBeenCalledWith(ACCOUNT_BIND_PERSON_COMMAND, {
      localAccountId: "acct_official",
      accessToken: official.accessToken,
      userId: sub,
      orgId: null,
      canonicalUserId: null,
      canonicalOrgId: null,
    })
  })

  it("does not undo a completed sign-in when the host mirror fails", async () => {
    // A desktop whose companion server has never started has no SecurityStore.
    const registry = await freshRegistry("host-down")
    const onHostMirrorFailed = jest.fn()

    const identity = await completeSignIn(session(), {
      localAccountId: "acct_alpha",
      registry,
      projection: collector().projection,
      host: { invokeFn: jest.fn().mockRejectedValue(new Error("no store")), isDesktop: () => true },
      onHostMirrorFailed,
    })

    expect(onHostMirrorFailed).toHaveBeenCalledTimes(1)
    expect(await registry.get("acct_alpha")).toMatchObject({ userId: identity.user.id })
    expect(identity.hostLink).toBe("unavailable")
  })

  it("reports the host link as connected on a desktop and not applicable elsewhere", async () => {
    const registry = await freshRegistry("host-link")
    const desktop = await completeSignIn(session(), {
      localAccountId: "acct_alpha",
      registry,
      projection: collector().projection,
      host: { invokeFn: jest.fn().mockResolvedValue(undefined), isDesktop: () => true },
    })
    expect(desktop.hostLink).toBe("connected")
    const web = await completeSignIn(session(), {
      localAccountId: "acct_alpha",
      registry,
      projection: collector().projection,
      host: { isDesktop: () => false },
    })
    expect(web.hostLink).toBe("not-applicable")
  })

  it("never reaches the projection or the host when the binding is refused", async () => {
    const registry = await freshRegistry("refused")
    await completeSignIn(session(), {
      localAccountId: "acct_alpha",
      registry,
      projection: collector().projection,
      host: { invokeFn: jest.fn(), isDesktop: () => false },
    })

    const { seen, projection } = collector()
    const invokeFn = jest.fn()
    await expect(
      completeSignIn(session({ sub: "logto_bob" }), {
        localAccountId: "acct_alpha",
        registry,
        projection,
        host: { invokeFn, isDesktop: () => true },
      })
    ).rejects.toThrow(UserBindingError)

    expect(seen).toHaveLength(0)
    expect(invokeFn).not.toHaveBeenCalled()
  })

  it("takes the profile over when the caller explicitly asks", async () => {
    const registry = await freshRegistry("takeover")
    await completeSignIn(session(), {
      localAccountId: "acct_alpha",
      registry,
      projection: collector().projection,
      host: { isDesktop: () => false },
    })
    const second = await completeSignIn(session({ sub: "logto_bob" }), {
      localAccountId: "acct_alpha",
      registry,
      projection: collector().projection,
      host: { isDesktop: () => false },
      takeOverProfile: true,
    })
    expect(await registry.get("acct_alpha")).toMatchObject({ userId: second.user.id })
  })
})

describe("completeSignOut", () => {
  it("deactivates the binding, retains ownership and tells the host to forget the person", async () => {
    const registry = await freshRegistry("sign-out")
    const invokeFn = jest.fn().mockResolvedValue(undefined)
    await completeSignIn(session(), {
      localAccountId: "acct_alpha",
      registry,
      projection: collector().projection,
      host: { isDesktop: () => false },
    })

    const cleanup = await completeSignOut({
      localAccountId: "acct_alpha",
      registry,
      host: { invokeFn, isDesktop: () => true },
      unlinkSelfBound: async () => [],
    })

    expect(cleanup).toEqual({ botLinks: "done", hostLink: "done" })
    expect(await registry.get("acct_alpha")).toBeNull()
    expect(await registry.getOwner("acct_alpha")).toMatchObject({ logtoSubject: "logto_ada" })
    await expect(
      completeSignIn(session({ sub: "logto_bob" }), {
        localAccountId: "acct_alpha",
        registry,
        projection: collector().projection,
        host: { isDesktop: () => false },
      })
    ).rejects.toMatchObject({ code: "already-bound-to-another-user" })
    expect(invokeFn).toHaveBeenCalledWith(ACCOUNT_UNBIND_PERSON_COMMAND, {
      localAccountId: "acct_alpha",
    })
  })

  it("unlinks the Feishu principals a self-bind admitted for the departing person", async () => {
    const registry = await freshRegistry("sign-out-unlink")
    const identity = await completeSignIn(session(), {
      localAccountId: "acct_alpha",
      registry,
      projection: collector().projection,
      host: { isDesktop: () => false },
    })
    const unlinkSelfBound = jest.fn(async () => ["fp_1"])

    await completeSignOut({
      localAccountId: "acct_alpha",
      registry,
      host: { isDesktop: () => false },
      unlinkSelfBound,
    })

    expect(unlinkSelfBound).toHaveBeenCalledWith({
      localAccountId: "acct_alpha",
      userId: identity.user.id,
    })
  })

  it("signs out even when unlinking the principals fails, and skips it when nobody was bound", async () => {
    const registry = await freshRegistry("sign-out-unlink-fails")
    await completeSignIn(session(), {
      localAccountId: "acct_alpha",
      registry,
      projection: collector().projection,
      host: { isDesktop: () => false },
    })
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    const failing = jest.fn(async () => {
      throw new Error("db closed")
    })

    const first = await completeSignOut({
      localAccountId: "acct_alpha",
      registry,
      host: { isDesktop: () => false },
      unlinkSelfBound: failing,
    })
    expect(first).toEqual({ botLinks: "failed", hostLink: "not-applicable" })
    expect(await registry.get("acct_alpha")).toBeNull()
    expect(warn).toHaveBeenCalled()

    const notCalled = jest.fn(async () => [])
    const second = await completeSignOut({
      localAccountId: "acct_alpha",
      registry,
      host: { isDesktop: () => false },
      unlinkSelfBound: notCalled,
    })
    expect(second.botLinks).toBe("not-applicable")
    expect(notCalled).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("is idempotent and survives a host that cannot be reached", async () => {
    const registry = await freshRegistry("sign-out-twice")
    const onHostMirrorFailed = jest.fn()
    const host = {
      invokeFn: jest.fn().mockRejectedValue(new Error("no store")),
      isDesktop: () => true,
    }

    await completeSignOut({ localAccountId: "acct_alpha", registry, host, onHostMirrorFailed })
    const again = await completeSignOut({
      localAccountId: "acct_alpha",
      registry,
      host,
      onHostMirrorFailed,
    })

    expect(again.hostLink).toBe("failed")
    expect(await registry.get("acct_alpha")).toBeNull()
    expect(onHostMirrorFailed).toHaveBeenCalledTimes(2)
  })

  it("leaves the projection alone, so names on old rows do not blank out", async () => {
    const registry = await freshRegistry("keeps-projection")
    const { seen, projection } = collector()
    await completeSignIn(session(), {
      localAccountId: "acct_alpha",
      registry,
      projection,
      host: { isDesktop: () => false },
    })
    await completeSignOut({
      localAccountId: "acct_alpha",
      registry,
      host: { isDesktop: () => false },
    })
    expect(seen).toHaveLength(1)
  })
})

describe("readSignedInPerson", () => {
  it("answers null for a profile nobody signed into", async () => {
    const registry = await freshRegistry("read-empty")
    expect(await readSignedInPerson({ localAccountId: "acct_alpha", registry })).toBeNull()
  })

  it("returns the binding after a sign-in", async () => {
    const registry = await freshRegistry("read-bound")
    const identity = await completeSignIn(session(), {
      localAccountId: "acct_alpha",
      registry,
      projection: collector().projection,
      host: { isDesktop: () => false },
    })
    expect(await readSignedInPerson({ localAccountId: "acct_alpha", registry })).toMatchObject({
      userId: identity.user.id,
      logtoSubject: "logto_ada",
    })
  })
})
