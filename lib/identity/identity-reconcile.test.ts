/** @jest-environment jsdom */
import "fake-indexeddb/auto"

let mockActiveAccountId = "acct_alpha"
jest.mock("@/lib/accounts/active-account-id", () => ({
  ...jest.requireActual("@/lib/accounts/active-account-id"),
  getActiveAccountId: () => mockActiveAccountId,
}))

import { ACCOUNT_REGISTRY_DB_NAME, CogniaAccountRegistryDB } from "@/lib/accounts/account-db"
import type { LogtoAuthCommitContext } from "@/lib/logto/app-session"
import type { LogtoSession } from "@/lib/logto/client"

import type { CloudSessionState } from "./cloud-session"
import { reconcileCloudIdentity, reconcileCloudIdentityOnce } from "./identity-reconcile"
import type { SignedInIdentity } from "./sign-in"
import { UserBindingRegistry } from "./user-binding"

const ISSUER = "https://id.example.test/api/auth"
const ALICE = `usr_${"a".repeat(32)}`

function token(payload: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`
}

function session(): LogtoSession {
  return {
    issuer: ISSUER,
    clientId: "app",
    resource: "https://api.example.test",
    accessToken: token({ sub: ALICE, name: "Alice", email: "alice@example.test" }),
    scopes: [],
  }
}

let registry: UserBindingRegistry
let dbIndex = 0

async function bindAlice(): Promise<void> {
  await registry.bind({
    localAccountId: "acct_alpha",
    userId: ALICE,
    logtoSubject: ALICE,
    logtoIssuer: ISSUER,
    displayName: "Alice",
    now: 1_000,
  })
}

const cleared = <T>(task: (context: LogtoAuthCommitContext) => Promise<T>) =>
  task({ assertCurrent: () => {} })

beforeEach(async () => {
  mockActiveAccountId = "acct_alpha"
  const name = `${ACCOUNT_REGISTRY_DB_NAME}-reconcile-${++dbIndex}`
  await new CogniaAccountRegistryDB(name).delete()
  registry = new UserBindingRegistry(new CogniaAccountRegistryDB(name))
})

describe("an interrupted sign-out", () => {
  const signedOut = async (): Promise<CloudSessionState> => ({ status: "signed-out" })

  it("is finished when the credentials are proven gone and the binding is unchanged", async () => {
    await bindAlice()
    const complete = jest.fn(async () => ({ botLinks: "done" as const, hostLink: "done" as const }))
    const outcome = await reconcileCloudIdentity("acct_alpha", {
      readState: signedOut,
      registry,
      withCleared: cleared,
      complete,
    })
    expect(outcome).toBe("binding-deactivated")
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({ localAccountId: "acct_alpha", registry })
    )
  })

  it("deactivates the binding for real through the default cleanup", async () => {
    await bindAlice()
    const outcome = await reconcileCloudIdentity("acct_alpha", {
      readState: signedOut,
      registry,
      withCleared: cleared,
      complete: (deps) =>
        jest
          .requireActual<typeof import("./complete-sign-in")>("./complete-sign-in")
          .completeSignOut({
            ...deps,
            host: { isDesktop: () => false },
            unlinkSelfBound: async () => [],
          }),
    })
    expect(outcome).toBe("binding-deactivated")
    expect(await registry.get("acct_alpha")).toBeNull()
    expect(await registry.getOwner("acct_alpha")).toMatchObject({ userId: ALICE })
  })

  it("leaves the binding when credentials are present, marked, or unreadable", async () => {
    await bindAlice()
    const complete = jest.fn()
    expect(
      await reconcileCloudIdentity("acct_alpha", {
        readState: signedOut,
        registry,
        withCleared: async () => null,
        complete,
      })
    ).toBe("skipped")
    expect(
      await reconcileCloudIdentity("acct_alpha", {
        readState: async () => {
          throw new Error("keyring locked")
        },
        registry,
        withCleared: cleared,
        complete,
      })
    ).toBe("skipped")
    expect(complete).not.toHaveBeenCalled()
    expect(await registry.get("acct_alpha")).not.toBeNull()
  })

  it("does not deactivate a binding a newer sign-in wrote meanwhile", async () => {
    await bindAlice()
    const complete = jest.fn()
    const outcome = await reconcileCloudIdentity("acct_alpha", {
      readState: signedOut,
      registry,
      withCleared: async (task) => {
        await registry.bind({
          localAccountId: "acct_alpha",
          userId: ALICE,
          logtoSubject: ALICE,
          logtoIssuer: ISSUER,
          now: 2_000,
        })
        return task({ assertCurrent: () => {} })
      },
      complete,
    })
    expect(outcome).toBe("skipped")
    expect(complete).not.toHaveBeenCalled()
  })

  it("has nothing to do without an active binding", async () => {
    expect(await reconcileCloudIdentity("acct_alpha", { readState: signedOut, registry })).toBe(
      "nothing-to-do"
    )
  })
})

describe("a sign-in whose profile cache did not land", () => {
  const active = async (): Promise<CloudSessionState> => ({
    status: "active",
    session: session(),
    identity: { userId: ALICE, logtoSubject: ALICE },
  })

  it("writes the cache for the same person while the profile is open", async () => {
    await bindAlice()
    const written: SignedInIdentity[] = []
    const outcome = await reconcileCloudIdentity("acct_alpha", {
      readState: active,
      registry,
      captureScope: () => () => {},
      projectionMissing: async () => true,
      writeProjection: async (identity) => {
        written.push(identity)
      },
    })
    expect(outcome).toBe("profile-repaired")
    expect(written).toHaveLength(1)
    expect(written[0]).toMatchObject({
      user: { id: ALICE, displayName: "Alice" },
      binding: { localAccountId: "acct_alpha", userId: ALICE },
    })
  })

  it("writes nothing when the cache is already there", async () => {
    await bindAlice()
    const writeProjection = jest.fn()
    expect(
      await reconcileCloudIdentity("acct_alpha", {
        readState: active,
        registry,
        captureScope: () => () => {},
        projectionMissing: async () => false,
        writeProjection,
      })
    ).toBe("nothing-to-do")
    expect(writeProjection).not.toHaveBeenCalled()
  })

  it("does not write into a profile that is not the open one", async () => {
    await bindAlice()
    mockActiveAccountId = "acct_beta"
    const writeProjection = jest.fn()
    expect(
      await reconcileCloudIdentity("acct_alpha", {
        readState: active,
        registry,
        projectionMissing: async () => true,
        writeProjection,
      })
    ).toBe("skipped")
    expect(writeProjection).not.toHaveBeenCalled()
  })

  it("skips when the profile closes before the write", async () => {
    await bindAlice()
    const writeProjection = jest.fn()
    expect(
      await reconcileCloudIdentity("acct_alpha", {
        readState: active,
        registry,
        captureScope: () => {
          throw new Error("profile closed")
        },
        projectionMissing: async () => true,
        writeProjection,
      })
    ).toBe("skipped")
    expect(writeProjection).not.toHaveBeenCalled()
  })

  it("keeps offline and lapsed sessions bound", async () => {
    await bindAlice()
    const complete = jest.fn()
    expect(
      await reconcileCloudIdentity("acct_alpha", {
        readState: async () => ({
          status: "offline",
          sessionMetadata: { issuer: ISSUER, clientId: "app", resource: "r", scopes: [] },
        }),
        registry,
        withCleared: cleared,
        complete,
      })
    ).toBe("nothing-to-do")
    expect(complete).not.toHaveBeenCalled()
  })
})

describe("reconcileCloudIdentityOnce", () => {
  it("shares one run among concurrent triggers for a profile", async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const readState = jest.fn(async (): Promise<CloudSessionState> => {
      await gate
      return { status: "signed-out" }
    })
    const first = reconcileCloudIdentityOnce("acct_alpha", { readState, registry })
    const second = reconcileCloudIdentityOnce("acct_alpha", { readState, registry })
    release()
    expect(await first).toBe("nothing-to-do")
    expect(await second).toBe("nothing-to-do")
    expect(readState).toHaveBeenCalledTimes(1)
    await reconcileCloudIdentityOnce("acct_alpha", { readState, registry })
    expect(readState).toHaveBeenCalledTimes(2)
  })
})
