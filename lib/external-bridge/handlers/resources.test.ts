/**
 * Coverage for the MCP `resources/*` handlers — listing + reading +
 * scope/uri parsing.
 */

import {
  listResources,
  parseResourceUri,
  readResource,
  scopeForResourceUri,
  __TESTING__,
} from "./resources"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { listSkills } from "@/lib/db/skills"
import { listCharacters } from "@/lib/db/characters"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
}, 30_000)

afterAll(dbFixture.dispose)

describe("parseResourceUri", () => {
  it("parses a character uri", () => {
    expect(parseResourceUri("cognia://character/lib-foo")).toEqual({
      kind: "character",
      id: "lib-foo",
    })
  })

  it("parses a skill uri with hyphenated id", () => {
    expect(parseResourceUri("cognia://skill/skill_abc123")).toEqual({
      kind: "skill",
      id: "skill_abc123",
    })
  })

  it("returns undefined for non-cognia scheme", () => {
    expect(parseResourceUri("https://example.com/foo")).toBeUndefined()
    expect(parseResourceUri("file:///tmp/foo")).toBeUndefined()
  })

  it("returns undefined for malformed uris", () => {
    expect(parseResourceUri("cognia://")).toBeUndefined()
    expect(parseResourceUri("cognia://skill/")).toBeUndefined()
    expect(parseResourceUri("cognia://skill")).toBeUndefined()
  })

  it("uses the documented scheme prefix", () => {
    expect(__TESTING__.SCHEME).toBe("cognia://")
  })
})

describe("scopeForResourceUri", () => {
  it("knows no wiki resource since Code Wiki was removed (ADR-0115 §12)", async () => {
    expect(await scopeForResourceUri("cognia://wiki/art-1")).toBeUndefined()
  })

  it("returns runtime:skills for any skill uri", async () => {
    expect(await scopeForResourceUri("cognia://skill/anything")).toBe("runtime:skills")
  })

  it("returns runtime:characters for any character uri", async () => {
    expect(await scopeForResourceUri("cognia://character/anything")).toBe("runtime:characters")
  })

  it("returns undefined for unrecognized kinds", async () => {
    expect(await scopeForResourceUri("cognia://unknown/x")).toBeUndefined()
  })

  it("returns undefined for malformed uris", async () => {
    expect(await scopeForResourceUri("garbage")).toBeUndefined()
  })
})

describe("listResources", () => {
  it("returns nothing when no scopes are enabled", async () => {
    expect(await listResources([])).toEqual([])
  })

  it("includes seeded skills when runtime:skills is enabled", async () => {
    const skills = await listSkills()
    if (skills.length === 0) return
    const out = await listResources(["runtime:skills"])
    const skillUris = out.filter((r) => r.uri.startsWith("cognia://skill/"))
    expect(skillUris.length).toBe(skills.length)
  })

  it("includes seeded characters when runtime:characters is enabled", async () => {
    const characters = await listCharacters()
    if (characters.length === 0) return
    const out = await listResources(["runtime:characters"])
    const charUris = out.filter((r) => r.uri.startsWith("cognia://character/"))
    expect(charUris.length).toBe(characters.length)
  })

  it("composes multiple scopes additively", async () => {
    const [skills, characters] = await Promise.all([listSkills(), listCharacters()])
    const out = await listResources(["runtime:skills", "runtime:characters"])
    expect(out).toHaveLength(skills.length + characters.length)
    expect(
      out.every(
        (r) => r.uri.startsWith("cognia://skill/") || r.uri.startsWith("cognia://character/")
      )
    ).toBe(true)
  })
})

describe("readResource", () => {
  it("reads no wiki resource since Code Wiki was removed", async () => {
    expect(await readResource("cognia://wiki/needle")).toBeUndefined()
  })

  it("renders a skill as SKILL.md with YAML front-matter", async () => {
    const skills = await listSkills()
    if (skills.length === 0) return
    const target = skills[0]
    const out = await readResource(`cognia://skill/${target.id}`)
    expect(out?.text).toMatch(/^---/) // YAML front-matter delimiter
    expect(out?.text).toContain(`name: ${target.name}`)
    expect(out?.mimeType).toBe("text/markdown")
  })

  it("returns undefined for an unknown skill id", async () => {
    expect(await readResource("cognia://skill/ghost")).toBeUndefined()
  })

  it("returns a character as JSON", async () => {
    const characters = await listCharacters()
    if (characters.length === 0) return
    const target = characters[0]
    const out = await readResource(`cognia://character/${target.id}`)
    expect(out?.mimeType).toBe("application/json")
    expect(JSON.parse(out!.text).id).toBe(target.id)
  })

  it("returns undefined for an unknown character id", async () => {
    expect(await readResource("cognia://character/ghost")).toBeUndefined()
  })

  it("returns undefined for malformed uris", async () => {
    expect(await readResource("garbage")).toBeUndefined()
    expect(await readResource("cognia://unknown/x")).toBeUndefined()
  })
})

it("reads an effective character rather than a stale variant snapshot", async () => {
  const { getDb } = await import("@/lib/db/schema")
  await getDb().characters.bulkPut([
    { id: "base", name: "Base", systemPrompt: "current" },
    {
      id: "child",
      name: "Child",
      systemPrompt: "stale",
      variant: { baseId: "base", ownFields: [] },
    },
  ] as never)
  const result = await readResource("cognia://character/child")
  expect(JSON.parse(result!.text).systemPrompt).toBe("current")
})
