import { TeamFilesClient } from "./client"
import { teamFolderExists } from "./folders"
import { FakeTeamFilesServer } from "./testing/fake-team-files-server"

const ORG = "org_acme"
const WS = "ws_design"

function setup() {
  const server = new FakeTeamFilesServer({
    orgId: ORG,
    workspaces: [{ id: WS, name: "Design", featureState: "available" }],
  })
  const client = new TeamFilesClient({ transport: server.personTransport(), orgId: ORG })
  return { server, client }
}

describe("teamFolderExists", () => {
  it("tells an empty folder from none, in one request", async () => {
    const { server, client } = setup()
    server.seedFolder(WS, "Empty")
    expect(await teamFolderExists(client, WS, "empty")).toBe(true)
    expect(server.requests).toHaveLength(1)
    expect(await teamFolderExists(client, WS, "Nowhere")).toBe(false)
    expect(await teamFolderExists(client, WS, "")).toBe(true)
  })

  it("reads a listing it is given instead of asking again", async () => {
    const { server, client } = setup()
    const folder = server.seedFolder(WS, "Empty")
    const listed = { items: [], folder }
    expect(await teamFolderExists(client, WS, "Empty", { listed })).toBe(true)
    expect(server.requests).toEqual([])
  })

  it("asks the folder around it where the server does not name the listed one", async () => {
    const { server, client } = setup()
    server.older = true
    server.seedFolder(WS, "docs/drafts")
    server.seed(WS, "docs/a.txt", new Uint8Array([1]))
    expect(await teamFolderExists(client, WS, "docs")).toBe(true)
    expect(await teamFolderExists(client, WS, "docs/drafts")).toBe(true)
    expect(await teamFolderExists(client, WS, "docs/draft")).toBe(false)
  })
})
