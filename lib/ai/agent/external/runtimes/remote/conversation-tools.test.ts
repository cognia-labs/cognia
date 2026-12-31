import type { RendererToolHost } from "../../session/renderer-tool-host"

import {
  __dropConversationToolsForTests,
  MAX_KEPT_TOOL_HOSTS,
  startConversationTools,
  toolTakingProfile,
} from "./conversation-tools"

interface FakeHost extends RendererToolHost {
  start: jest.Mock
  pause: jest.Mock
  close: jest.Mock
}

const hosts: FakeHost[] = []
let catalog = "tools-1"

function create(): FakeHost {
  const url = `http://127.0.0.1:${4100 + hosts.length}/cognia-tools`
  const host: FakeHost = {
    isCurrentHost: () => true,
    start: jest.fn(async () => ({
      mcpServers: [{ type: "http", name: "cognia-tools", url, headers: [] }],
      proxiedMcpServers: [{ type: "http", name: "github", url: `${url}/github`, headers: [] }],
      catalogFingerprint: catalog,
      sandboxToolHostLeaseId: `lease-${hosts.indexOf(host)}`,
    })),
    pause: jest.fn(async () => undefined),
    close: jest.fn(async () => undefined),
  }
  hosts.push(host)
  return host
}

const turn = (chat = "chat-1", agentId = "eac_1", signal?: AbortSignal) =>
  startConversationTools(
    chat,
    { agentId, sendOptions: {} as never, ...(signal ? { signal } : {}) },
    create
  )

beforeEach(() => {
  hosts.length = 0
  catalog = "tools-1"
})
afterEach(__dropConversationToolsForTests)

it("keeps one address from turn to turn", async () => {
  const first = await turn()
  expect(first).toMatchObject({
    changed: true,
    sandboxToolHostLeaseId: "lease-0",
    mcpServers: [{ name: "cognia-tools" }, { name: "github" }],
  })
  await first.release()
  const second = await turn()

  expect(second.changed).toBe(false)
  expect(second.mcpServers).toEqual(first.mcpServers)
  expect(hosts).toHaveLength(1)
  expect(hosts[0].pause).toHaveBeenCalledTimes(1)
  expect(hosts[0].close).not.toHaveBeenCalled()
})

it("says when the agent's session was started with other tools", async () => {
  await (await turn()).release()
  catalog = "tools-2"

  const next = await turn()
  expect(next.changed).toBe(true)
  await next.release()
  await expect(turn()).resolves.toMatchObject({ changed: false })
})

it("gives each conversation and each agent its own", async () => {
  await (await turn("chat-1", "eac_1")).release()
  await (await turn("chat-1", "eac_2")).release()
  await (await turn("chat-2", "eac_1")).release()

  await expect(turn("chat-1", "eac_1")).resolves.toMatchObject({ changed: false })
  expect(hosts).toHaveLength(3)
})

it("opens another one when the kept one has ended", async () => {
  await (await turn()).release()
  hosts[0].start.mockRejectedValue(new Error("lease has expired"))

  await expect(turn()).resolves.toMatchObject({
    changed: true,
    mcpServers: [{ url: "http://127.0.0.1:4101/cognia-tools" }, {}],
  })
  expect(hosts[0].close).toHaveBeenCalledTimes(1)
})

it("reports a first one that does not start, and a turn that was stopped", async () => {
  const failing = () => {
    const host = create()
    host.start.mockRejectedValue(new Error("EADDRINUSE"))
    return host
  }
  await expect(
    startConversationTools("chat-1", { agentId: "eac_1", sendOptions: {} as never }, failing)
  ).rejects.toThrow("EADDRINUSE")
  expect(hosts[0].close).toHaveBeenCalledTimes(1)

  await (await turn()).release()
  hosts[1].start.mockRejectedValue(new Error("aborted"))
  await expect(turn("chat-1", "eac_1", AbortSignal.abort())).rejects.toThrow("aborted")
  expect(hosts).toHaveLength(2)
})

it("does not hand one turn's tools to another", async () => {
  await turn()
  await expect(turn()).rejects.toThrow("still uses")
})

it("drops an address it cannot pause", async () => {
  const first = await turn()
  hosts[0].pause.mockRejectedValue(new Error("sidecar restarted"))
  await first.release()

  await expect(turn()).resolves.toMatchObject({ changed: true })
  expect(hosts).toHaveLength(2)
})

it("ends the longest unused address over the limit, never one in use", async () => {
  await turn("busy")
  for (let index = 0; index < MAX_KEPT_TOOL_HOSTS; index += 1) {
    await (await turn(`chat-${index}`)).release()
  }

  expect(hosts[0].close).not.toHaveBeenCalled()
  expect(hosts[1].close).toHaveBeenCalledTimes(1)
  expect(hosts[2].close).not.toHaveBeenCalled()
})

it("offers Cognia's tools only to an agent that can take them", () => {
  expect(toolTakingProfile("acp")).not.toBeNull()
  expect(toolTakingProfile("unheard-of" as never)).toBeNull()
})
