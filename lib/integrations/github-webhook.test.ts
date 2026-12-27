/** @jest-environment jsdom */

import type { IntegrationAccountRow } from "@/lib/db/integration-types"
import {
  createIntegrationAccount,
  getIntegrationAccount,
  updateIntegrationAccount,
} from "@/lib/db/integrations"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  finishGithubWebhookChanges,
  rotateGithubWebhookSecret,
  type GithubWebhookDependencies,
} from "./github-webhook"
import { IngressRouteSyncError } from "./ingress-client"

const URL_1 = "https://hooks.example/route-1"
const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

/** GitHub, the keyring and the listener, each able to fail at a chosen moment. */
class World {
  secrets = new Map([["old", "old secret"]])
  github = { url: "https://elsewhere.example", secret: "old secret" }
  /** What GitHub answers next: a status, "lost" after it applied, or undefined for its normal work. */
  answers: Array<number | "lost"> = []
  requests = 0
  failing = new Set<"save" | "sync" | "delete" | "switch">()
  listenerSecret = "old secret"

  deps: GithubWebhookDependencies = {
    request: (async (_session: string, path: string, init: { body: Record<string, string> }) => {
      expect(path).toBe("/app/hook/config")
      this.requests += 1
      const answer = this.answers.shift()
      if (typeof answer === "number") return { status: answer, headers: {}, data: {} }
      this.github = { url: init.body.url, secret: init.body.secret }
      if (answer === "lost") throw new Error("socket hang up")
      return { status: 200, headers: {}, data: {} }
    }) as unknown as GithubWebhookDependencies["request"],
    loadSecret: async (handle) => this.secrets.get(handle) ?? null,
    saveSecret: async (handle, secret) => {
      this.fail("save")
      this.secrets.set(handle, secret)
    },
    deleteSecret: async (handle) => {
      this.fail("delete")
      this.secrets.delete(handle)
    },
    accountsOfApp: async () => {
      this.fail("switch")
      return getDb().integrationAccounts.where("providerId").equals("github-app").toArray()
    },
    syncIngress: async () => {
      this.fail("sync")
      const [account] = await getDb().integrationAccounts.toArray()
      this.listenerSecret = this.secrets.get(account.ingressEndpoint!.secretHandle) ?? "none"
      return 1
    },
  }

  private fail(step: "save" | "sync" | "delete" | "switch") {
    if (this.failing.has(step)) throw new Error(`${step} failed`)
  }
}

async function appAccount(remoteAccountId: string, endpoint?: Record<string, unknown>) {
  const { id } = await createIntegrationAccount("github-delivery", {
    integrationId: "github",
    providerId: "github-app",
    authSessionId: `session-${remoteAccountId}`,
    remoteAccountId,
    label: "GitHub",
    dedicatedAppConfirmed: true,
  })
  if (endpoint) {
    await updateIntegrationAccount("github-delivery", id, {
      ingressEndpoint: {
        id: "endpoint",
        accountId: id,
        routeId: "route-1",
        secretHandle: "old",
        enabled: true,
        createdAt: "2026-08-09T00:00:00.000Z",
        updatedAt: "2026-08-09T00:00:00.000Z",
        ...endpoint,
      },
    })
  }
  return load(id)
}
const load = async (id: string) =>
  (await getIntegrationAccount("github-delivery", id)) as IntegrationAccountRow

/** Everybody uses the same secret, and it is the only one kept. */
async function expectSettled(world: World, id: string, secret: string) {
  const account = await load(id)
  expect(world.github).toEqual({ url: URL_1, secret })
  expect([...world.secrets.entries()]).toEqual([[account.ingressEndpoint!.secretHandle, secret]])
  expect(world.listenerSecret).toBe(secret)
  expect(account.webhookChange).toBeUndefined()
}

describe("rotateGithubWebhookSecret", () => {
  it("gives GitHub, the account and the listener the new secret and deletes the old one", async () => {
    const world = new World()
    const account = await appAccount("42", {})
    await rotateGithubWebhookSecret(account, URL_1, "new secret", world.deps)
    await expectSettled(world, account.id, "new secret")
  })

  it("undoes the change when GitHub refuses it", async () => {
    const world = new World()
    const account = await appAccount("42", {})
    world.answers = [422]
    await expect(
      rotateGithubWebhookSecret(account, URL_1, "new secret", world.deps)
    ).rejects.toThrow("status 422")
    expect(await load(account.id)).toMatchObject({ ingressEndpoint: { secretHandle: "old" } })
    expect(await load(account.id)).not.toHaveProperty("githubWebhookUrl")
    expect((await load(account.id)).webhookChange).toBeUndefined()
    expect([...world.secrets.keys()]).toEqual(["old"])
  })

  it("leaves nothing behind when the new secret cannot be stored", async () => {
    const world = new World()
    const account = await appAccount("42", {})
    world.failing.add("save")
    await expect(
      rotateGithubWebhookSecret(account, URL_1, "new secret", world.deps)
    ).rejects.toThrow("save failed")
    expect(world.requests).toBe(0)
    expect((await load(account.id)).webhookChange).toBeUndefined()
  })

  it.each([
    ["GitHub's answer is lost", (world: World) => (world.answers = ["lost"])],
    ["GitHub fails", (world: World) => (world.answers = [502])],
    ["the accounts cannot be switched", (world: World) => world.failing.add("switch")],
  ])("goes on with the same secret on the next run when %s", async (_why, interrupt) => {
    const world = new World()
    const account = await appAccount("42", {})
    interrupt(world)
    await expect(
      rotateGithubWebhookSecret(account, URL_1, "new secret", world.deps)
    ).rejects.toThrow()
    // Both secrets are kept while nobody knows which one GitHub signs with.
    expect(world.secrets.size).toBe(2)
    world.failing.clear()
    await finishGithubWebhookChanges(world.deps)
    await expectSettled(world, account.id, "new secret")
  })

  it.each(["sync", "delete"] as const)(
    "never takes back a secret in use when the %s step fails, and finishes later",
    async (step) => {
      const world = new World()
      const account = await appAccount("42", {})
      world.failing.add(step)
      await rotateGithubWebhookSecret(account, URL_1, "new secret", world.deps)
      const { secretHandle } = (await load(account.id)).ingressEndpoint!
      expect(world.secrets.get(secretHandle)).toBe("new secret")
      expect(world.secrets.has("old")).toBe(true)
      world.failing.clear()
      await finishGithubWebhookChanges(world.deps)
      await expectSettled(world, account.id, "new secret")
      expect(world.requests).toBe(1)
    }
  )

  it("does not wait for a route that is not its own", async () => {
    const world = new World()
    const account = await appAccount("42", {})
    world.deps.syncIngress = async () => {
      world.listenerSecret = "new secret"
      throw new IngressRouteSyncError(new Map([["another", new Error("refused")]]))
    }
    await rotateGithubWebhookSecret(account, URL_1, "new secret", world.deps)
    await expectSettled(world, account.id, "new secret")
  })

  it("settles an interrupted change before the next one, and keeps no secret of either", async () => {
    const world = new World()
    const account = await appAccount("42", {})
    world.failing.add("delete")
    await rotateGithubWebhookSecret(account, URL_1, "second", world.deps)
    await rotateGithubWebhookSecret(await load(account.id), URL_1, "third", world.deps)
    expect(world.secrets.size).toBe(3)
    world.failing.clear()
    await finishGithubWebhookChanges(world.deps)
    await expectSettled(world, account.id, "third")
  })

  it("gives every installation of the App the one endpoint its webhook has", async () => {
    const world = new World()
    const first = await appAccount("42", {})
    const second = await appAccount("43", { routeId: "route-2", secretHandle: "other" })
    const third = await appAccount("44")
    world.secrets.set("other", "other secret")
    await rotateGithubWebhookSecret(first, URL_1, "new secret", world.deps)
    const { secretHandle } = (await load(first.id)).ingressEndpoint!
    for (const { id } of [first, second, third]) {
      expect((await load(id)).ingressEndpoint).toMatchObject({
        accountId: id,
        routeId: "route-1",
        secretHandle,
      })
      expect((await load(id)).githubWebhookUrl).toBe(URL_1)
    }
    expect([...world.secrets.keys()]).toEqual([secretHandle])
  })

  it("never writes the loopback listener's address over the App's webhook", async () => {
    const world = new World()
    const account = await appAccount("42", {})
    await expect(
      rotateGithubWebhookSecret(account, "http://127.0.0.1:4455/x", "new secret", world.deps)
    ).rejects.toThrow("public https")
    await expect(
      rotateGithubWebhookSecret(
        { ...account, dedicatedAppConfirmed: false },
        URL_1,
        "new secret",
        world.deps
      )
    ).rejects.toThrow("dedicated")
    expect(world.requests).toBe(0)
    expect(world.secrets.size).toBe(1)
  })
})
