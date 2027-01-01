import { port } from "./queries"

it("provides the read-only queries and nothing that changes a file", () => {
  expect(Object.keys(port).sort()).toEqual(["allowedActions", "get", "list", "subscribe"])
})
