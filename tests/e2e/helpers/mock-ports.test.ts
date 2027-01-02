import { createMockAnthropicServer } from "../mocks/anthropic/server"
import { createMockLarkServer } from "../mocks/lark/server"
import { createMockVectorDbServer } from "../mocks/vector-db/server"

it.each([
  ["Anthropic", createMockAnthropicServer],
  ["Lark", createMockLarkServer],
  ["vector DB", createMockVectorDbServer],
] as const)(
  "%s reports a busy port so global setup can start its own server",
  async (_, create) => {
    const owner = create()
    const second = create()
    await owner.start(0)
    try {
      await expect(second.start(owner.port)).rejects.toMatchObject({ code: "EADDRINUSE" })
      await second.start(0)
      try {
        expect(second.port).toBeGreaterThan(0)
        expect(second.port).not.toBe(owner.port)
      } finally {
        await second.stop()
      }
    } finally {
      await owner.stop()
    }
  }
)
