import { searchProviders } from "./search-providers"

describe("the terminal module's palette providers", () => {
  it("contributes project actions and the SSH workspace rows, each once", () => {
    expect(searchProviders.map((provider) => provider.id)).toEqual([
      "builtin.project-actions",
      "builtin.ssh-workspaces.recent",
      "builtin.ssh-workspaces.open",
    ])
  })
})
