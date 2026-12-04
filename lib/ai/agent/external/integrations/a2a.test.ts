import { A2aClientAdapter } from "@cognia/agent-a2a/client"
import { A2A_EXECUTION_SEMANTICS } from "@cognia/agent-a2a/manifest"
import { accountA2aSessionStore, createA2aAdapterFactory } from "./a2a"

const rows = {
  getA2aSession: jest.fn(async (_id: string): Promise<unknown> => undefined),
  putA2aSession: jest.fn(async (_row: unknown) => undefined),
  deleteA2aSession: jest.fn(async (_id: string) => undefined),
}
jest.mock("@/lib/db/external-agent-a2a-sessions", () => ({
  getA2aSession: (id: string) => rows.getA2aSession(id),
  putA2aSession: (row: unknown) => rows.putA2aSession(row),
  deleteA2aSession: (id: string) => rows.deleteA2aSession(id),
}))

describe("A2A host wiring", () => {
  it("builds the a2a adapter with remote, task-cancel semantics", () => {
    const adapter = createA2aAdapterFactory(jest.fn())()
    expect(adapter).toBeInstanceOf(A2aClientAdapter)
    expect(adapter.protocol).toBe("a2a")
    expect(adapter.semantics).toBe(A2A_EXECUTION_SEMANTICS)
  })

  it("sends through the fetch it was built with", async () => {
    const fetch = jest.fn(async () => new Response("{}", { status: 404 }))
    const adapter = createA2aAdapterFactory(fetch)()
    await adapter
      .connect({
        id: "a",
        name: "A",
        protocol: "a2a",
        transport: "http",
        network: { endpoint: "https://agent.example" },
      } as never)
      .catch(() => undefined)
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("https://agent.example/"),
      expect.anything()
    )
  })

  it("applies the app's PII gate to outbound messages", async () => {
    const adapter = createA2aAdapterFactory(jest.fn())() as unknown as {
      outboundGate: (payload: unknown) => boolean
    }
    expect(adapter.outboundGate({ text: "mail alice@example.com" })).toBe(false)
  })

  it("creates an independent adapter per configuration", () => {
    const factory = createA2aAdapterFactory(jest.fn())
    expect(factory()).not.toBe(factory())
  })

  it("keeps sessions in the account database by default", async () => {
    const adapter = createA2aAdapterFactory(jest.fn())() as unknown as {
      sessionStore: unknown
    }
    expect(adapter.sessionStore).toBe(accountA2aSessionStore)

    const record = {
      sessionId: "s1",
      agentId: "a",
      endpointKey: "k",
      contextId: "ctx",
      createdAt: 1,
      updatedAt: 2,
    }
    rows.getA2aSession.mockResolvedValueOnce(record)
    await expect(accountA2aSessionStore.get("s1")).resolves.toBe(record)
    await accountA2aSessionStore.put(record)
    await accountA2aSessionStore.delete("s1")
    expect(rows.getA2aSession).toHaveBeenCalledWith("s1")
    expect(rows.putA2aSession).toHaveBeenCalledWith(record)
    expect(rows.deleteA2aSession).toHaveBeenCalledWith("s1")
  })
})
