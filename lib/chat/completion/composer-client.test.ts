import type { ChatSession } from "@cognia/agent-config-types"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { buildComposerUtilityClient } from "./composer-client"

jest.mock("@/lib/ai/generation/utility-client", () => ({ buildUtilityLlmClient: jest.fn() }))
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: {
    getState: () => ({ settings: { composerAssistance: { model: { model: "chosen" } } } }),
  },
}))

it("returns the active composer override to callers even when the direct client is unavailable", () => {
  const session = { id: "chat" } as ChatSession
  jest.mocked(buildUtilityLlmClient).mockReturnValue(null)
  expect(buildComposerUtilityClient(session, "composer-enhance")).toEqual({
    client: null,
    override: { model: "chosen" },
  })
  expect(buildUtilityLlmClient).toHaveBeenCalledWith({
    session,
    featureId: "composer-enhance",
    appSettings: { composerAssistance: { model: { model: "chosen" } } },
    override: { model: "chosen" },
  })
})
