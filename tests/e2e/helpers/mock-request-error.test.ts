import { once } from "node:events"
import { createConnection } from "node:net"
import { setImmediate } from "node:timers/promises"
import { createMockCompanionServer } from "../mobile/mock-v2-server"
import { createMockAnthropicServer } from "../mocks/anthropic/server"
import { createMockLarkServer } from "../mocks/lark/server"
import { createMockVectorDbServer } from "../mocks/vector-db/server"

it.each([
  ["Companion", createMockCompanionServer],
  ["Anthropic", createMockAnthropicServer],
  ["Lark", createMockLarkServer],
  ["vector DB", createMockVectorDbServer],
] as const)("%s separates a closed client from a malformed JSON request", async (_, create) => {
  const env = jest.replaceProperty(process, "env", { ...process.env, NODE_ENV: "development" })
  let server: ReturnType<typeof create>
  try {
    server = create()
  } finally {
    env.restore()
  }
  const error = jest.spyOn(console, "error").mockImplementation(() => {})
  try {
    await server.start(0)
    const signal = AbortSignal.timeout(3_000)
    const socket = createConnection(server.port, "127.0.0.1")
    try {
      await once(socket, "connect", { signal })
      socket.write(
        [
          "POST /interrupted HTTP/1.1",
          "Host: localhost",
          "Content-Type: application/json",
          "Content-Length: 75",
          "Expect: 100-continue",
          "",
          "",
        ].join("\r\n")
      )
      const [ack] = await once(socket, "data", { signal })
      expect(ack.toString()).toContain("100 Continue")
      socket.end("{")
      await once(socket, "close", { signal })
    } finally {
      socket.destroy()
    }
    const invalid = await fetch(`http://127.0.0.1:${server.port}/invalid`, {
      signal,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    })
    expect(invalid.status).toBe(400)
    await invalid.text()
    await setImmediate()
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ type: "entity.parse.failed" }))
    expect(error).not.toHaveBeenCalledWith(expect.objectContaining({ type: "request.aborted" }))
  } finally {
    error.mockRestore()
    await server.stop()
  }
})
