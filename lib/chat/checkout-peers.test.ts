import type { ChatSession } from "@cognia/agent-config-types"
import { localCheckoutPeers } from "./checkout-peers"

const row = (id: string, location: "local" | "managedWorktree", projectRoot?: string) =>
  ({ id, executionContext: { location, projectRoot } }) as unknown as Pick<
    ChatSession,
    "id" | "executionContext"
  >

describe("localCheckoutPeers", () => {
  it("names the running conversations that work directly in the checkout", () => {
    expect(
      localCheckoutPeers(
        [
          row("a", "local", "/repo"),
          row("b", "local", "/repo/"),
          row("c", "managedWorktree", "/repo"),
          row("d", "local", "/other"),
        ],
        "/repo"
      )
    ).toEqual(["a", "b"])
  })

  it("ignores rows without a directory or an execution context", () => {
    expect(
      localCheckoutPeers(
        [
          row("a", "local", ""),
          row("b", "local"),
          { id: "c" } as Pick<ChatSession, "id" | "executionContext">,
        ],
        "/repo"
      )
    ).toEqual([])
  })
})
