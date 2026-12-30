import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { connectGithubToken } from "./github-connection"
import {
  fineGrained,
  githubUser,
  installGithubHost,
  installGithubPlugin,
  personWith,
  scriptedGithub,
  tokenRow,
} from "./github-test-support"

it("answers /user by token and everything else from the script", async () => {
  const github = scriptedGithub({ good: githubUser(1, "octo") })
  const ask = (path: string, token: string) =>
    github.fetch(`https://api.github.com${path}`, { headers: { authorization: `Bearer ${token}` } })
  expect(await (await ask("/user", "good")).json()).toEqual({ id: 1, login: "octo" })
  expect((await ask("/user", "bad")).status).toBe(401)
  github.answer = ({ token }) => ({ status: 418, body: { token } })
  expect((await ask("/repos/a/b", "good")).status).toBe(418)
  github.answer = () => ({ offline: true })
  await expect(ask("/repos/a/b", "good")).rejects.toThrow("Failed to fetch")
  expect(github.requests).toHaveLength(4)
})

describe("installGithubHost", () => {
  const restoreDb = setupDbTestFixture({ seeded: false })

  it.each([1, 2])("sees the secrets of the test that runs, run %i", async (run) => {
    await restoreDb()
    const host = installGithubHost()
    installGithubPlugin()
    expect(host.everySecret()).toBe("")
    const token = fineGrained(`run${run}`)
    const github = scriptedGithub({ [token]: githubUser(run, "octo") })
    await connectGithubToken({ token }, { fetch: github.fetch })
    expect(host.everySecret()).toContain(token)
    host.dispose()
  })
})

it("groups a person's rows the way the page does", () => {
  const token = tokenRow("k1", { kind: "self" })
  expect(personWith([token], { account: { label: "work" } })).toMatchObject({
    id: "a1",
    account: { label: "work" },
    connection: { accountLabel: "octo", keys: [token] },
  })
})
