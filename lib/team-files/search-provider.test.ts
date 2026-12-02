import type { GlobalSearchProviderInput } from "@/lib/global-search/types"

import { TeamFilesClient } from "./client"
import {
  createTeamFilesSearchProvider,
  searchProviders,
  TEAM_FILES_PROVIDER_ID,
} from "./search-provider"
import { FakeTeamFilesServer } from "./testing/fake-team-files-server"

const ORG = "org_search"
const WS_A = "ws_design"
const WS_B = "ws_ops"

function makeInput(text: string, limit = 10): GlobalSearchProviderInput {
  return {
    query: {
      raw: text,
      text,
      needle: text.toLowerCase(),
      filters: {},
      tokens: [],
    },
    ctx: {} as GlobalSearchProviderInput["ctx"],
    limit,
    signal: new AbortController().signal,
  }
}

describe("team-files global search provider (F10a)", () => {
  it("exports the registered provider under builtin.team-files", () => {
    expect(searchProviders.map((p) => p.id)).toEqual([TEAM_FILES_PROVIDER_ID])
    expect(searchProviders[0]?.kind).toBe("team-file")
  })

  it("returns ACL-filtered org-wide file and folder hits with /files deep links", async () => {
    const server = new FakeTeamFilesServer({
      orgId: ORG,
      workspaces: [
        { id: WS_A, name: "Design", role: "member" },
        { id: WS_B, name: "Ops", role: "member" },
      ],
    })
    const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
    const entry = server.seed(WS_A, "Specs/roadmap-q4.md", new Uint8Array([1, 2, 3]))
    await client.createFolder(WS_B, { path: "Roadmap-Archive" })
    // Restricted folder without grant must never leak into ⌘K results.
    await client.createFolder(WS_B, { path: "Secret", restricted: true })
    server.seed(WS_B, "Secret/roadmap-confidential.md", new Uint8Array([9]))

    const provider = createTeamFilesSearchProvider({
      resolveSession: async () => ({ client }),
    })

    const result = await provider.search(makeInput("roadmap"))
    expect(result.items.map((item) => item.title).sort()).toEqual([
      "Roadmap-Archive",
      "roadmap-q4.md",
    ])
    const fileHit = result.items.find((item) => item.title === "roadmap-q4.md")!
    expect(fileHit.subtitle).toBe("Design / Specs")
    expect(fileHit.action).toEqual({
      type: "navigate",
      href: `/files?section=team%3Aws_design%3ASpecs&item=${encodeURIComponent(`team:${WS_A}:${entry.id}`)}`,
    })
    const folderHit = result.items.find((item) => item.title === "Roadmap-Archive")!
    expect(folderHit.action).toEqual({
      type: "navigate",
      href: "/files?section=team%3Aws_ops%3ARoadmap-Archive",
    })
  })

  it("stays silent for short queries or signed-out users without making requests", async () => {
    const resolveSession = jest.fn(async () => null)
    const provider = createTeamFilesSearchProvider({ resolveSession })

    expect((await provider.search(makeInput("a"))).items).toEqual([])
    expect(resolveSession).not.toHaveBeenCalled()

    expect((await provider.search(makeInput("roadmap"))).items).toEqual([])
    expect(resolveSession).toHaveBeenCalledTimes(1)
  })
})
