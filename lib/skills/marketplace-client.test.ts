import { createSkillsShClient, parseSkillsShTriple, toMarketplaceItem } from "./marketplace-client"

it("uses the caller's transport and keeps anonymous snapshot hashes separate from local digests", async () => {
  const get = jest
    .fn()
    .mockResolvedValue({ files: [{ path: "SKILL.md", contents: "hi" }], hash: "server" })
  const item = toMarketplaceItem({ triple: "owner/repo/test", name: "test", source: "owner/repo" })
  await expect(createSkillsShClient(get).fetchSkillsShDetail(item)).resolves.toMatchObject({
    hash: "server",
  })
  expect(get).toHaveBeenCalledWith("https://skills.sh/api/download/owner/repo/test")
})
it.each(["a/../b", "a/b/%2f", "a/b/c/d", "a/b/c?x", "a/b/#name", "a//b/c"])(
  "rejects invalid source %s",
  (source) => {
    expect(parseSkillsShTriple(source)).toBeNull()
  }
)
