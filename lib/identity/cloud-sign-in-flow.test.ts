import { subscribeAccountScopeChanged } from "@/lib/accounts/active-account-id"
import type { LogtoSession } from "@/lib/logto/client"
import { CollabError, type CollabAccountMembership } from "@/lib/collab/client"

import type { ReadyDeployment } from "./deployment-discovery"
import {
  CloudSignInError,
  ORGANIZATIONS_SCOPE,
  adoptOrganization,
  claimDeployment,
  logtoConfigFor,
  isFinalInvitationRefusal,
  redeemInvitation,
  resolveStanding,
  settleAfterSignIn,
  signInWithDeployment,
} from "./cloud-sign-in-flow"
import { SignInIncompleteError } from "./auth-operation"
import type { LinkSignedInIdentitiesReport } from "./link-signed-in-identities"
import { PENDING_INVITATION_KEY, readPendingInvitation } from "./pending-invitation"

const deployment: ReadyDeployment = {
  status: "ready",
  baseUrl: "https://host.example",
  config: {
    deploymentMode: "multi-tenant",
    hostId: "host",
    oidc: {
      issuer: "https://logto.example/oidc",
      webClientId: "web-app",
      nativeClientId: "native-app",
      audience: "https://api.example",
      scopes: ["collab:read"],
    },
  } as ReadyDeployment["config"],
  social: [{ provider: "github", directSignIn: "social:github" }],
  collaborationServiceUrl: "https://collab.example",
  registrationPolicy: "bootstrap-then-invite",
  webOrigin: null,
}

const session: LogtoSession = {
  issuer: "https://logto.example/oidc",
  clientId: "web-app",
  resource: "https://api.example",
  accessToken: "at-plain",
  refreshToken: "rt-1",
  scopes: ["openid", "offline_access", ORGANIZATIONS_SCOPE],
}

const membership = (overrides: Partial<CollabAccountMembership> = {}): CollabAccountMembership => ({
  orgId: "org_server0000000000000000",
  orgName: "Acme",
  logtoOrganizationId: "lorg_1",
  userId: "usr_server0000000000000000",
  orgRole: "owner",
  workspaceCount: 1,
  ...overrides,
})

const IDENTITIES = [
  { provider: "github", subject: "12345", label: "ada" },
  { provider: "feishu-web", subject: "on_union", tenant: "tk_1" },
]

function harness(
  memberships: CollabAccountMembership[] = [membership()],
  identities: typeof IDENTITIES | undefined = undefined
) {
  const client = {
    accountMemberships: jest.fn(async () => ({
      subject: "sub",
      memberships,
      ...(identities ? { identities } : {}),
    })),
    bootstrapAccount: jest.fn(async () => ({
      operationId: "op",
      orgId: "org_new00000000000000000000",
      userId: "usr_new00000000000000000000",
      logtoOrganizationId: "lorg_new",
    })),
    acceptInvitationByToken: jest.fn(async () => ({
      operationId: "op",
      orgId: "org_inv00000000000000000000",
      userId: "usr_inv00000000000000000000",
      logtoOrganizationId: "lorg_inv",
      invitationId: "inv_1",
    })),
  }
  const registry = {
    get: jest.fn(async () => ({
      localAccountId: "acct_a",
      userId: "usr_derived00000000000000",
      logtoSubject: "sub",
      logtoIssuer: session.issuer,
    })),
    setOrgId: jest.fn(async () => ({}) as never),
    reconcileUserId: jest.fn(async () => ({}) as never),
  }
  const deps = {
    localAccountId: "acct_a",
    signIn: jest.fn(async () => session),
    complete: jest.fn(async () => undefined),
    validate: jest.fn(async () => {}),
    refresh: jest.fn(async (config: { organizationId?: string }) => ({
      ...session,
      accessToken: `at-${config.organizationId}`,
      organizationId: config.organizationId,
    })),
    save: jest.fn(async () => undefined),
    load: jest.fn(async () => session),
    registry: registry as never,
    makeClient: jest.fn(() => client),
    saveConnection: jest.fn((_: string, connection: { baseUrl: string }) => connection),
    reconcile: jest.fn(async () => ({}) as never),
    linkIdentities: jest.fn(async (): Promise<LinkSignedInIdentitiesReport> => ({
      linked: [],
      conflicts: [],
      skipped: [],
    })),
    attachPrincipals: jest.fn(async () => ({
      attached: [] as string[],
      foreign: [] as string[],
      awaitingApproval: [] as string[],
      unavailable: 0,
    })),
    refreshPlane: jest.fn(async () => null),
    operationId: () => "op_fixed",
    now: () => 99,
    fetchImpl: jest.fn() as unknown as typeof fetch,
  }
  return { client, registry, deps }
}

describe("logtoConfigFor", () => {
  it("picks the client for the callback kind, adds the organizations scope, and passes direct sign-in", () => {
    const web = logtoConfigFor(deployment, {
      redirectUri: "https://app/logto/callback",
      clientKind: "web",
      directSignIn: "social:github",
    })
    expect(web).toMatchObject({
      issuer: deployment.config.oidc!.issuer,
      clientId: "web-app",
      resource: "https://api.example",
      directSignIn: "social:github",
    })
    expect(web.scopes).toEqual(["collab:read", ORGANIZATIONS_SCOPE])
    const native = logtoConfigFor(deployment, {
      redirectUri: "http://127.0.0.1:1/cb",
      clientKind: "native",
    })
    expect(native.clientId).toBe("native-app")
    expect(native).not.toHaveProperty("directSignIn")
    // A deployment that announces no kind is Logto.
    expect(native.issuerKind).toBe("logto")
  })

  it("asks a generic OIDC issuer for no organizations scope", () => {
    const generic: ReadyDeployment = {
      ...deployment,
      config: {
        ...deployment.config,
        oidc: { ...deployment.config.oidc!, issuerKind: "oidc" },
      },
    }
    const config = logtoConfigFor(generic, {
      redirectUri: "cn.cognia.app:/auth/callback",
      clientKind: "native",
    })
    expect(config.issuerKind).toBe("oidc")
    expect(config.scopes).toEqual(["collab:read"])
  })
})

describe("signInWithDeployment", () => {
  it("signs in with the discovered configuration and binds the profile", async () => {
    const { deps } = harness()
    const drivers = { openUrl: () => {}, waitForCode: async () => ({ code: "c", state: "s" }) }
    const result = await signInWithDeployment(
      deployment,
      { kind: "social", directSignIn: "social:github" },
      drivers,
      { redirectUri: "https://app/cb", clientKind: "web" },
      deps
    )
    expect(result).toBe(session)
    expect(deps.signIn).toHaveBeenCalledWith(
      expect.objectContaining({ clientId: "web-app", directSignIn: "social:github" }),
      drivers,
      {
        localAccountId: "acct_a",
        beforeCommit: expect.any(Function),
        afterCommit: expect.any(Function),
      }
    )
    expect(deps.complete).toHaveBeenCalledWith(session, { localAccountId: "acct_a" })
  })

  it("reports the profile's read-back state when binding fails after the commit", async () => {
    const { deps } = harness()
    const failure = signInWithDeployment(
      deployment,
      { kind: "logto" },
      { openUrl: () => {}, waitForCode: async () => ({ code: "c", state: "s" }) },
      { redirectUri: "https://app/cb", clientKind: "web" },
      {
        ...deps,
        complete: async () => {
          throw new Error("binding write failed")
        },
        readState: async () => ({
          status: "reauth-required",
          reason: "binding-missing",
          sessionMetadata: null,
        }),
      }
    )
    await expect(failure).rejects.toBeInstanceOf(SignInIncompleteError)
    await expect(failure).rejects.toMatchObject({ state: "reauth-required" })
  })

  it("uses a manual configuration verbatim", async () => {
    const { deps } = harness()
    const config = {
      issuer: "https://other/oidc",
      clientId: "c",
      redirectUri: "r",
      resource: "res",
    }
    await signInWithDeployment(
      deployment,
      { kind: "manual", config },
      { openUrl: () => {}, waitForCode: async () => ({ code: "c", state: "s" }) },
      { redirectUri: "unused", clientKind: "web" },
      deps
    )
    expect(deps.signIn).toHaveBeenCalledWith(config, expect.anything(), expect.anything())
  })
})

describe("resolveStanding", () => {
  it("reads the memberships with the plain token and classifies them", async () => {
    const none = harness([])
    expect(await resolveStanding(deployment, session, none.deps)).toEqual({
      kind: "none",
      identities: [],
    })
    expect(none.deps.makeClient).toHaveBeenCalledWith("https://collab.example", "at-plain")
    const one = harness([membership()], IDENTITIES)
    expect(await resolveStanding(deployment, session, one.deps)).toMatchObject({
      kind: "one",
      identities: IDENTITIES,
    })
    const many = harness([membership(), membership({ orgId: "org_two0000000000000000000" })])
    expect(await resolveStanding(deployment, session, many.deps)).toMatchObject({ kind: "many" })
  })

  it("refuses without a collaboration service", async () => {
    await expect(
      resolveStanding({ ...deployment, collaborationServiceUrl: null }, session, harness().deps)
    ).rejects.toMatchObject({ code: "no-collaboration-service" })
  })
})

describe("adoptOrganization", () => {
  const target = {
    orgId: "org_server0000000000000000",
    logtoOrganizationId: "lorg_1",
    userId: "usr_server0000000000000000",
  }

  it("publishes one committed scope and returns while other rosters are still loading", async () => {
    const { deps, registry } = harness()
    const listener = jest.fn()
    const unsubscribe = subscribeAccountScopeChanged(listener)
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    let started!: () => void
    const refreshing = new Promise<void>((resolve) => {
      started = resolve
    })
    const refreshPlane = jest.fn(() => {
      started()
      return pending
    })
    try {
      const adoption = adoptOrganization(deployment, session, target, {
        ...deps,
        saveConnection: undefined,
        refreshPlane,
      })
      await refreshing
      const result = await Promise.race([adoption, Promise.resolve("waiting on rosters")])
      expect(result).toMatchObject({ orgId: target.orgId })
      expect(listener).toHaveBeenCalledTimes(1)
      expect(listener.mock.invocationCallOrder[0]).toBeGreaterThan(
        registry.setOrgId.mock.invocationCallOrder[0]
      )
      expect(refreshPlane).toHaveBeenCalledWith("acct_a")
    } finally {
      release()
      unsubscribe()
    }
  })

  it.each(["complete", "binding-read"])(
    "stops settlement when the profile changes during %s",
    async (boundary) => {
      const { deps, registry } = harness()
      let current = true
      const assertCurrent = () => {
        if (!current) throw new Error("profile changed")
      }
      if (boundary === "complete") {
        deps.complete.mockImplementationOnce(async () => {
          current = false
        })
      } else {
        registry.get.mockImplementationOnce(async () => {
          current = false
          return {
            localAccountId: "acct_a",
            userId: "usr_derived00000000000000",
            logtoSubject: "sub",
            logtoIssuer: session.issuer,
          }
        })
      }
      await expect(
        adoptOrganization(deployment, session, target, { ...deps, assertCurrent })
      ).rejects.toThrow("profile changed")
      expect(deps.reconcile).not.toHaveBeenCalled()
      expect(registry.setOrgId).not.toHaveBeenCalled()
      expect(deps.saveConnection).not.toHaveBeenCalled()
      expect(deps.refreshPlane).not.toHaveBeenCalled()
    }
  )

  /**
   * The whole point of adopting: an organization token, the binding on the
   * server's ids with the derived one kept as an alias, the connection, and
   * a first pull. In that order.
   */
  it("mints an org token, rebinds to the server's ids, connects, and pulls", async () => {
    const { deps, registry } = harness()
    const adopted = await adoptOrganization(deployment, session, target, deps)
    expect(deps.refresh).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "lorg_1", clientId: "web-app" }),
      "rt-1",
      expect.anything()
    )
    expect(deps.save).toHaveBeenCalledWith(
      expect.objectContaining({ accessToken: "at-lorg_1", organizationId: "lorg_1" }),
      "acct_a"
    )
    expect(deps.complete).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "lorg_1" }),
      {
        localAccountId: "acct_a",
        assertCurrent: expect.any(Function),
        deferScopeNotification: true,
      }
    )
    expect(deps.reconcile).toHaveBeenCalledWith(
      {
        localAccountId: "acct_a",
        legacyUserId: "usr_derived00000000000000",
        canonicalUserId: target.userId,
        accessToken: "at-lorg_1",
        orgId: target.orgId,
        now: 99,
      },
      { registry, assertCurrent: expect.any(Function) }
    )
    expect(registry.setOrgId).toHaveBeenCalledWith("acct_a", target.orgId, 99, expect.any(Function))
    expect(deps.saveConnection).toHaveBeenCalledWith("acct_a", {
      baseUrl: "https://collab.example",
    })
    expect(deps.refreshPlane).toHaveBeenCalledWith("acct_a")
    expect(adopted).toMatchObject({ orgId: target.orgId, userId: target.userId, reconciled: true })
  })

  it("remembers the web origin beside the connection when the deployment names one", async () => {
    const { deps } = harness()
    await adoptOrganization(
      { ...deployment, webOrigin: "https://app.example.com" },
      session,
      target,
      deps
    )
    expect(deps.saveConnection).toHaveBeenCalledWith("acct_a", {
      baseUrl: "https://collab.example",
      webOrigin: "https://app.example.com",
    })
  })

  it("does not reconcile when the binding already carries the server's user id", async () => {
    const { deps, registry } = harness()
    registry.get.mockResolvedValueOnce({
      localAccountId: "acct_a",
      userId: target.userId,
      logtoSubject: "sub",
      logtoIssuer: session.issuer,
    })
    const adopted = await adoptOrganization(deployment, session, target, deps)
    expect(deps.reconcile).not.toHaveBeenCalled()
    expect(adopted.reconciled).toBe(false)
  })

  /** The login and the IM principal become one person here, on the server's id. */
  it("links the reported social identities onto the server's user id, and surfaces conflicts", async () => {
    const { deps } = harness()
    deps.linkIdentities.mockResolvedValueOnce({
      linked: [],
      conflicts: [
        { provider: "lark", subject: "on_union", tenant: "tk_1", existingUserId: "usr_im_first" },
      ],
      skipped: [],
    })
    const adopted = await adoptOrganization(
      deployment,
      session,
      { ...target, identities: IDENTITIES },
      deps
    )
    expect(deps.linkIdentities).toHaveBeenCalledWith({
      userId: target.userId,
      identities: IDENTITIES,
      assertCurrent: expect.any(Function),
    })
    expect(adopted.identityConflicts).toEqual([
      { provider: "lark", subject: "on_union", tenant: "tk_1", existingUserId: "usr_im_first" },
    ])
  })

  it("writes the login subject onto the Feishu principals the linked identities name", async () => {
    const { deps } = harness()
    const linked = [
      {
        id: "lark:tk_1:on_union",
        userId: target.userId,
        provider: "lark" as const,
        subject: "on_union",
        tenant: "tk_1",
        linkedAt: 99,
      },
    ]
    deps.linkIdentities.mockResolvedValueOnce({ linked, conflicts: [], skipped: [] })
    deps.attachPrincipals.mockResolvedValueOnce({
      attached: ["fp_1"],
      foreign: ["fp_2"],
      awaitingApproval: [],
      unavailable: 0,
    })
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})

    await adoptOrganization(deployment, session, { ...target, identities: IDENTITIES }, deps)

    expect(deps.attachPrincipals).toHaveBeenCalledWith({
      assertCurrent: expect.any(Function),
      userId: target.userId,
      logtoSubject: "sub",
      identities: linked,
      now: 99,
    })
    // A principal of another person is reported, never silently merged.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Feishu principals"), ["fp_2"])
    warn.mockRestore()
  })

  it("skips the principal join when nothing was linked", async () => {
    const { deps } = harness()
    await adoptOrganization(deployment, session, { ...target, identities: IDENTITIES }, deps)
    expect(deps.attachPrincipals).not.toHaveBeenCalled()
  })

  it("adopts without identities when the server reported none, and survives a failed link", async () => {
    const { deps } = harness()
    const plain = await adoptOrganization(deployment, session, target, deps)
    expect(deps.linkIdentities).not.toHaveBeenCalled()
    expect(plain.identityConflicts).toEqual([])
    deps.linkIdentities.mockRejectedValueOnce(new Error("dexie closed"))
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    const adopted = await adoptOrganization(
      deployment,
      session,
      { ...target, identities: IDENTITIES },
      deps
    )
    expect(adopted.orgId).toBe(target.orgId)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it("keeps the refresh token when the org token answer omits one", async () => {
    const { deps } = harness()
    deps.refresh.mockResolvedValueOnce({
      ...session,
      accessToken: "x",
      refreshToken: undefined,
    } as never)
    await adoptOrganization(deployment, session, target, deps)
    expect(deps.save).toHaveBeenCalledWith(
      expect.objectContaining({ refreshToken: "rt-1" }),
      "acct_a"
    )
  })

  it("needs a refresh token to mint an org token", async () => {
    await expect(
      adoptOrganization(deployment, { ...session, refreshToken: undefined }, target, harness().deps)
    ).rejects.toBeInstanceOf(CloudSignInError)
  })

  it("refuses to adopt an organization for an inactive profile when another profile DB is open", async () => {
    const { deps, registry } = harness()
    await expect(
      adoptOrganization(deployment, session, target, {
        ...deps,
        openAccountId: () => "acct_other",
      })
    ).rejects.toMatchObject({
      code: "inactive-profile",
    })
    expect(deps.refresh).not.toHaveBeenCalled()
    expect(deps.save).not.toHaveBeenCalled()
    expect(deps.complete).not.toHaveBeenCalled()
    expect(registry.setOrgId).not.toHaveBeenCalled()
  })
})

describe("claimDeployment and redeemInvitation", () => {
  it("claims with the credential and adopts the org the server created", async () => {
    const { client, deps } = harness([])
    const adopted = await claimDeployment(
      deployment,
      session,
      { credential: " secret ", orgName: " Acme ", email: "a@example.com" },
      deps
    )
    expect(client.bootstrapAccount).toHaveBeenCalledWith({
      operationId: "op_fixed",
      credential: "secret",
      orgName: "Acme",
      email: "a@example.com",
    })
    expect(adopted.orgId).toBe("org_new00000000000000000000")
    expect(deps.refresh).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: "lorg_new" }),
      "rt-1",
      expect.anything()
    )
  })

  it("redeems a token and adopts the org it named", async () => {
    const { client, deps } = harness([])
    const adopted = await redeemInvitation(deployment, session, " TOKEN ", deps)
    expect(client.acceptInvitationByToken).toHaveBeenCalledWith({
      operationId: "op_fixed",
      token: "TOKEN",
    })
    expect(adopted.orgId).toBe("org_inv00000000000000000000")
  })
})

/** An access token whose payload names `sub`, the way Logto mints them. */
function sessionFor(subject: string): LogtoSession {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")
  return { ...session, accessToken: `${encode({ alg: "none" })}.${encode({ sub: subject })}.sig` }
}

function memoryStore() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    map,
  }
}

const INVITE = "Qm9uam91ciBsZSBtb25kZSwgamUgc3VpcyB1biB0b2tlbg"

describe("invitation redemption is one resumable operation (F19)", () => {
  it("reuses the recorded operation after a lost response and drops the token only once adopted", async () => {
    const pendingInvitations = memoryStore()
    const { client, deps } = harness([])
    const ada = sessionFor("logto-ada")
    let minted = 0
    const run = {
      ...deps,
      load: jest.fn(async () => ada),
      pendingInvitations,
      operationId: () => `op_attempt_${++minted}`,
    }
    client.acceptInvitationByToken.mockRejectedValueOnce(new TypeError("network down"))
    await expect(redeemInvitation(deployment, ada, INVITE, run)).rejects.toThrow("network down")
    expect(readPendingInvitation(pendingInvitations)).toEqual({
      token: INVITE,
      operationId: "op_attempt_1",
      subject: "logto-ada",
    })

    await redeemInvitation(deployment, ada, INVITE, run)
    expect(client.acceptInvitationByToken).toHaveBeenLastCalledWith({
      operationId: "op_attempt_1",
      token: INVITE,
    })
    expect(minted).toBe(1)
    expect(pendingInvitations.map.has(PENDING_INVITATION_KEY)).toBe(false)
  })

  it("keeps the attempt when adoption fails after the server committed", async () => {
    const pendingInvitations = memoryStore()
    const { deps } = harness([])
    const ada = sessionFor("logto-ada")
    const run = {
      ...deps,
      load: jest.fn(async () => ada),
      pendingInvitations,
      operationId: () => "op_kept_1",
      refresh: jest.fn(async () => {
        throw new Error("issuer unreachable")
      }),
    }
    await expect(redeemInvitation(deployment, ada, INVITE, run)).rejects.toThrow(
      "issuer unreachable"
    )
    expect(readPendingInvitation(pendingInvitations)?.operationId).toBe("op_kept_1")
  })

  it("starts a new operation for another account and forgets a token the server refused for good", async () => {
    const pendingInvitations = memoryStore()
    const { client, deps } = harness([])
    let minted = 0
    const run = { ...deps, pendingInvitations, operationId: () => `op_${++minted}_aaaaaaaa` }
    client.acceptInvitationByToken.mockRejectedValueOnce(new CollabError(502, "idp"))
    await expect(
      redeemInvitation(deployment, sessionFor("logto-ada"), INVITE, run)
    ).rejects.toThrow()
    expect(readPendingInvitation(pendingInvitations)?.subject).toBe("logto-ada")

    // Bob signs in on the same tab: Ada's operation is not his to resume.
    client.acceptInvitationByToken.mockRejectedValueOnce(new CollabError(410, "gone"))
    await expect(
      redeemInvitation(deployment, sessionFor("logto-bob"), INVITE, run)
    ).rejects.toThrow()
    expect(client.acceptInvitationByToken).toHaveBeenLastCalledWith({
      operationId: "op_2_aaaaaaaa",
      token: INVITE,
    })
    expect(pendingInvitations.map.has(PENDING_INVITATION_KEY)).toBe(false)
  })

  it("separates final refusals from failures a retry can fix", () => {
    for (const status of [400, 403, 404, 409, 410]) {
      expect(isFinalInvitationRefusal(new CollabError(status, "no"))).toBe(true)
    }
    for (const status of [401, 408, 429, 500, 502, 503]) {
      expect(isFinalInvitationRefusal(new CollabError(status, "retry"))).toBe(false)
    }
    expect(isFinalInvitationRefusal(new TypeError("offline"))).toBe(false)
  })

  it("settles a kept invitation before looking at memberships", async () => {
    const pendingInvitations = memoryStore()
    pendingInvitations.setItem(
      PENDING_INVITATION_KEY,
      JSON.stringify({ token: INVITE, operationId: null, subject: null })
    )
    const { client, deps } = harness([membership()])
    const ada = sessionFor("logto-ada")
    const result = await settleAfterSignIn(deployment, ada, {
      ...deps,
      load: jest.fn(async () => ada),
      pendingInvitations,
    })
    expect(result).toMatchObject({
      outcome: "adopted",
      adopted: { orgId: "org_inv00000000000000000000" },
    })
    expect(client.accountMemberships).not.toHaveBeenCalled()
  })
})

describe("settleAfterSignIn", () => {
  it("adopts the single org, offers several, and reports none", async () => {
    const one = harness([membership()], IDENTITIES)
    expect(await settleAfterSignIn(deployment, session, one.deps)).toMatchObject({
      outcome: "adopted",
      adopted: { orgId: "org_server0000000000000000" },
    })
    // The identities travel into adoption, so the join happens on the first pass.
    expect(one.deps.linkIdentities).toHaveBeenCalledWith({
      assertCurrent: expect.any(Function),
      userId: "usr_server0000000000000000",
      identities: IDENTITIES,
    })
    const many = harness(
      [membership(), membership({ orgId: "org_two0000000000000000000" })],
      IDENTITIES
    )
    expect(await settleAfterSignIn(deployment, session, many.deps)).toMatchObject({
      outcome: "choose",
      identities: IDENTITIES,
    })
    const none = harness([])
    expect(await settleAfterSignIn(deployment, session, none.deps)).toEqual({
      outcome: "unaffiliated",
    })
  })
})
