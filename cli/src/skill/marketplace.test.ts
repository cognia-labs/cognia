/** @jest-environment node */
import { bundledRegistryItems } from "@/lib/skills/registry-catalog"
import { reviewSkill, resolveSkillSource, searchSkills, validateSkillSnapshot } from "./marketplace"

const item = resolveSkillSource("owner/repo/write")
const manifest = {
  path: "SKILL.md",
  contents: "---\nname: write\ndescription: Help write\n---\n\nWrite things.",
}
const originalFetch = global.fetch
beforeEach(() => {
  global.fetch = jest.fn()
})
afterEach(() => {
  global.fetch = originalFetch
})

it("normalizes direct references and exact skills.sh URLs", () => {
  expect(resolveSkillSource("https://skills.sh/owner/repo/write/")).toEqual(item)
})
it.each([
  "a/b",
  "http://skills.sh/a/b/c",
  "https://skills.sh.example.com/a/b/c",
  "https://skills.sh/a/../b/c/d",
  "https://user@skills.sh/a/b/c",
  "a/b/c/../../x",
  "a/b/.",
  "a/b/%2e%2e",
  "a/b/CON",
])("rejects %s", (ref) => {
  expect(() => resolveSkillSource(ref)).toThrow()
  expect(fetch).not.toHaveBeenCalled()
})
it("bounds anonymous search and never sends credentials to the audit service", async () => {
  await expect(searchSkills("a")).resolves.toEqual([])
  expect(fetch).not.toHaveBeenCalled()
  ;(fetch as jest.Mock).mockImplementation(async (url: string) => {
    if (url.includes("/api/search"))
      return Response.json({
        skills: [
          { id: item.sourceId, source: "owner/repo", name: "write" },
          { id: "a/b/..", name: "bad" },
        ],
      })
    if (url.includes("/audit?")) return Response.json({ write: { ath: { risk: "high" } } })
    return Response.json({ files: [manifest], hash: "external" })
  })
  expect(await searchSkills("write")).toHaveLength(1)
  const result = await reviewSkill(item)
  expect(result.files).toEqual([manifest])
  expect(result.risk).toBe("high")
  expect(result.hash).toMatch(/^sha256:/)
  expect(
    (fetch as jest.Mock).mock.calls.every(
      ([, init]) => !init.headers.Authorization && init.redirect === "error"
    )
  ).toBe(true)
})
it("distinguishes an unavailable audit from missing reports and rate limits", async () => {
  ;(fetch as jest.Mock).mockImplementation(async (url: string) =>
    url.includes("/audit?")
      ? new Response(null, { status: 503 })
      : Response.json({ files: [manifest] })
  )
  expect((await reviewSkill(item)).risk).toBe("unavailable")
  ;(fetch as jest.Mock).mockImplementation(async (url: string) =>
    url.includes("/audit?")
      ? new Response(null, { status: 404 })
      : Response.json({ files: [manifest] })
  )
  expect((await reviewSkill(item)).risk).toBe("missing")
  ;(fetch as jest.Mock).mockResolvedValueOnce(new Response(null, { status: 429 }))
  await expect(searchSkills("foo")).rejects.toMatchObject({ code: "limited" })
})
it("only fetches pinned bundled registry locations and indicates single-manifest installs", async () => {
  const source = bundledRegistryItems()[0]
  ;(fetch as jest.Mock).mockResolvedValueOnce(new Response(manifest.contents))
  const review = await reviewSkill(source)
  expect(review.files).toEqual([manifest])
  expect(review.risk).toBe("missing")
  await expect(
    reviewSkill({ ...source, rawSkillUrl: "https://example.org/a" })
  ).rejects.toMatchObject({ code: "badRef" })
  expect(fetch).toHaveBeenCalledTimes(1)
})
it.each([
  "../outside",
  "/root",
  "C:/test",
  "assets/../x",
  "x\\y",
  "a/skill.md",
  "SKILL.md",
  "abc.",
  "sub/NUL.txt",
  "..",
  "a\u0000b",
])("rejects invalid resource paths %s", (name) => {
  expect(() =>
    validateSkillSnapshot([manifest, { path: name, contents: "text" }], item.name)
  ).toThrow()
})
it("rejects duplicate paths, absent manifests, unsupported entries and oversized UTF-8 files", () => {
  expect(() => validateSkillSnapshot([{ path: "other", contents: "hello" }], item.name)).toThrow()
  expect(() =>
    validateSkillSnapshot(
      [manifest, { path: "readme", contents: "a" }, { path: "README", contents: "b" }],
      item.name
    )
  ).toThrow()
  expect(() =>
    validateSkillSnapshot(
      [manifest, { path: "resource", contents: "a", type: "symlink" }],
      item.name
    )
  ).toThrow()
  expect(() =>
    validateSkillSnapshot(
      [manifest, { path: "resource", contents: "汉".repeat(800000) }],
      item.name
    )
  ).toThrow()
})
