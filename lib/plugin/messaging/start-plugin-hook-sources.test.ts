jest.mock("./external-agent-config-hook-source", () => ({
  installExternalAgentConfigHookSource: jest.fn(),
}))
jest.mock("./glance-visibility-hook-source", () => ({
  installGlanceVisibilityHookSource: jest.fn(),
}))
jest.mock("./workflow-registry-hook-source", () => ({
  installWorkflowRegistryHookSource: jest.fn(),
}))
jest.mock("./chat-lifecycle-hook-source", () => ({
  installChatLifecycleHookSource: jest.fn(),
}))
jest.mock("./stream-hook-source", () => ({
  installStreamHookSource: jest.fn(),
}))

import { installExternalAgentConfigHookSource } from "./external-agent-config-hook-source"
import { installGlanceVisibilityHookSource } from "./glance-visibility-hook-source"
import { installWorkflowRegistryHookSource } from "./workflow-registry-hook-source"
import { installChatLifecycleHookSource } from "./chat-lifecycle-hook-source"
import { installStreamHookSource } from "./stream-hook-source"
import { startPluginHookSources } from "./start-plugin-hook-sources"

describe("startPluginHookSources", () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it("installs all five hook sources and disposes them in reverse order", () => {
    const order: string[] = []
    jest.mocked(installExternalAgentConfigHookSource).mockReturnValue(() => order.push("external"))
    jest.mocked(installGlanceVisibilityHookSource).mockReturnValue(() => order.push("glance"))
    jest.mocked(installWorkflowRegistryHookSource).mockReturnValue(() => order.push("workflow"))
    jest.mocked(installChatLifecycleHookSource).mockReturnValue(() => order.push("chat"))
    jest.mocked(installStreamHookSource).mockReturnValue(() => order.push("stream"))

    const stop = startPluginHookSources()
    stop()
    expect(order).toEqual(["stream", "chat", "workflow", "glance", "external"])
  })

  it("rolls back already-installed sources if a later installer throws", () => {
    const disposeExternal = jest.fn()
    jest.mocked(installExternalAgentConfigHookSource).mockReturnValue(disposeExternal)
    jest.mocked(installGlanceVisibilityHookSource).mockImplementation(() => {
      throw new Error("boom")
    })

    expect(() => startPluginHookSources()).toThrow("boom")
    expect(disposeExternal).toHaveBeenCalledTimes(1)
  })
})
