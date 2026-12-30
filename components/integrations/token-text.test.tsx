import { renderHook } from "@testing-library/react"
import { accountRow, appWith, personWith, tokenRow } from "@/lib/integrations/github-test-support"
import type { IntegrationAccountGroup } from "@/lib/integrations/account-groups"
import { useTokenText } from "./token-text"

const text = () => renderHook(() => useTokenText()).result.current
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString()
const alone = (patch: Parameters<typeof accountRow>[1]): IntegrationAccountGroup => {
  const account = accountRow("a1", patch)
  return { id: "a1", account, rows: [account] }
}

it.each([
  [{ kind: "self" }, "octo"],
  [{ kind: "owner", owner: "acme" }, "acme"],
  [{ kind: "all" }, "All repositories"],
  [{ kind: "unknown" }, "Owner not stated"],
] as const)("names a token after what it covers: %j", (reach, name) => {
  expect(text().tokenName(tokenRow("k1", reach), "octo")).toBe(name)
})

it("calls an App's key by what it is, not by what it reaches", () => {
  const [key] = appWith().connection!.keys
  expect(text().tokenName(key, "acme")).toBe("GitHub App")
  expect(text().tokenFormat(key.format)).not.toBe(text().tokenFormat(undefined))
  expect(text().expiry(key)).toBeUndefined()
})

it.each([
  [{ expiresAt: inDays(-3) }, /^Expired /, true],
  [{ expiresAt: inDays(3) }, /^Expires in 3 days$/, true],
  [{ expiresAt: inDays(40) }, /^Expires /, false],
  [{ format: "classic" }, /^Does not expire$/, false],
] as const)("warns a week before a token ends: %j", (patch, words, soon) => {
  expect(text().expiry(tokenRow("k1", { kind: "self" }, patch))).toEqual({
    text: expect.stringMatching(words),
    soon,
  })
})

it("claims nothing about the end of a token GitHub named none for", () => {
  expect(
    text().expiry(tokenRow("k1", { kind: "self" }, { format: "fine-grained" }))
  ).toBeUndefined()
})

it("says what an account without a list of tokens signs in with", () => {
  const name = (group: IntegrationAccountGroup) => text().onlyCredential(group).name
  expect(name(alone({}))).toBe("Personal access token")
  expect(name(alone({ providerId: "github-app" }))).toBe("GitHub App")
  expect(name(alone({ providerId: "feishu", connectionId: "c1" }))).toBe("Your authorization")
  expect(name(alone({ providerId: "tracker" }))).toBe("Stored credential")
  expect(
    text().tokenFormat(
      personWith([tokenRow("k", { kind: "all" }, { format: "classic" })]).connection!.keys[0].format
    )
  ).toBe("Classic token")
})

it("shows the repositories of a consumer, or why it stands still", () => {
  const bot = {
    kind: "bot",
    id: "b",
    name: "Reviewer",
    repositories: ["a/b", "a/c", "a/d"],
  } as const
  const use = { ...bot, repositories: [...bot.repositories] }
  expect(text().consumerName(use)).toBe("Reviewer")
  expect(text().consumerDetail(use, "ok")).toBe("a/b and 2 more repositories")
  expect(text().consumerDetail({ ...use, repositories: ["a/b"] }, "ok")).toBe("a/b")
  expect(text().consumerDetail({ ...use, repositories: [] }, "ok")).toBe("Bot")
  expect(text().consumerDetail(use, "refused")).toBe("Stopped until you fix it")
  expect(text().consumerDetail(use, "waiting")).toBe("Waiting to go on")
  expect(text().consumerName({ kind: "backup", id: "backup", repositories: [] })).toBe(
    "Data backup"
  )
})

it("does not say “in 0 seconds”", () => {
  expect(text().ago(Date.now() - 5_000)).toBe("just now")
  expect(text().ago(Date.now() - 3_600_000)).not.toBe("just now")
})
