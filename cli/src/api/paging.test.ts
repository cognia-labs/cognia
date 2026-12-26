import { API_COMMANDS } from "./catalog"
import { paginationPlan } from "./paging"
import { commandForWire } from "./types"

const string = { type: "string" }
const list = { type: "array", items: string }

function takes(...names: string[]) {
  return {
    type: "object",
    properties: Object.fromEntries(names.map((name) => [name, string])),
  }
}

describe("paginationPlan", () => {
  const page = { type: "object", properties: { items: list, nextPageToken: string } }

  it("reads both conventions out of the schemas", () => {
    expect(paginationPlan({ inputSchema: takes("pageToken"), outputSchema: page })).toEqual({
      request: "pageToken",
      continuation: "nextPageToken",
      list: "items",
    })
    expect(
      paginationPlan({
        inputSchema: takes("cursor"),
        outputSchema: {
          type: "object",
          properties: { rows: list, nextCursor: string, hasMore: { type: "boolean" } },
        },
      })
    ).toEqual({ request: "cursor", continuation: "nextCursor", list: "rows" })
  })

  it("finds the page among the shapes a command may answer", () => {
    const refusal = { type: "object", properties: { ok: { const: false }, code: string } }
    expect(
      paginationPlan({
        inputSchema: takes("pageToken"),
        outputSchema: {
          oneOf: [{ $ref: "#/$defs/Page" }, refusal],
          $defs: {
            Page: {
              type: "object",
              properties: { folders: { $ref: "#/$defs/Folders" }, nextPageToken: string },
            },
            Folders: list,
          },
        },
      })
    ).toEqual({ request: "pageToken", continuation: "nextPageToken", list: "folders" })
  })

  it.each([
    ["no schemas", {}],
    ["a token nothing continues", { inputSchema: takes("pageToken"), outputSchema: takes("runs") }],
    ["a continuation nothing takes", { inputSchema: takes(), outputSchema: page }],
    [
      "two lists and no way to tell which one pages",
      {
        inputSchema: takes("pageToken"),
        outputSchema: { type: "object", properties: { a: list, b: list, nextPageToken: string } },
      },
    ],
    [
      "two shapes that both page",
      { inputSchema: takes("pageToken"), outputSchema: { oneOf: [page, page] } },
    ],
    [
      "a definition that is not there",
      { inputSchema: takes("pageToken"), outputSchema: { $ref: "#/$defs/Gone" } },
    ],
  ])("has no plan for %s", (_case, schemas) => {
    expect(paginationPlan(schemas)).toBeNull()
  })

  it("can follow every command that takes a page token, on every wire", () => {
    const stuck = API_COMMANDS.flatMap((entry) =>
      entry.wires.flatMap((wire) => {
        const command = commandForWire(entry, wire)
        const { properties } = command.inputSchema as { properties?: Record<string, unknown> }
        return properties && "pageToken" in properties && !paginationPlan(command)
          ? [`${entry.name} (${wire})`]
          : []
      })
    )
    expect(stuck).toEqual([])
    // Lists whose page sits beside a refusal, and one whose rows are not `items`.
    for (const [name, rows] of [
      ["files_library_list", "items"],
      ["files_library_collection_list", "items"],
      ["files_library_folder_list", "folders"],
      ["memory_list", "items"],
      ["workflow_run_list", "items"],
    ]) {
      const entry = API_COMMANDS.find((command) => command.name === name)!
      expect(paginationPlan(commandForWire(entry, "internal"))).toMatchObject({ list: rows })
    }
  })
})
