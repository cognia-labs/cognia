import { githubUser, scriptedGithub } from "./github-test-support"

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
