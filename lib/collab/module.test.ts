import collabModule from "./module"
import { port } from "./ports/shared-session-access"

describe("collab module manifest", () => {
  it("declares a stable module whose real-world smoke is still owed", () => {
    expect(collabModule).toMatchObject({ id: "collab", kind: "module", stage: "stable" })
    expect(collabModule.acceptance).toEqual({ realSmoke: "pending" })
  })

  it("provides the shared-session checks the kernel asks through the port", async () => {
    expect(collabModule.provides?.map((provision) => provision.port)).toEqual([
      "shared-session-access",
    ])
    const loaded = (await collabModule.provides![0].load()) as { port: unknown }
    expect(loaded.port).toBe(port)
  })

  it("never imports the file space, which builds on it", () => {
    expect(collabModule.dependsOn).toEqual([
      "data",
      "device",
      "diagnostic-service",
      "export",
      "git",
      "issues",
      "twin",
    ])
    expect(collabModule.dependsOn).not.toContain("filespace")
  })

  it("claims only the mirror tables no other module reads, and owns the mirror", () => {
    expect(collabModule.tables).toEqual([
      "collabChatApprovals",
      "collabChatAttachments",
      "collabChatEvents",
      "collabChatInvites",
      "collabChatSessions",
    ])
    expect(collabModule.owns).toEqual(["lib/db/collab-chat-mirror.ts"])
  })

  it("offers its client and shared-chat helpers, never the port implementation", () => {
    expect(collabModule.api).toEqual(
      expect.arrayContaining([
        "lib/collab/client.ts",
        "lib/collab/runtime-client.ts",
        "lib/collab/shared-session-access.ts",
        "lib/collab/shared-run-coordinator.ts",
      ])
    )
    // The kernel reaches these through `shared-session-access`, not an import.
    expect(collabModule.api).not.toContain("lib/collab/ports/shared-session-access.ts")
    expect(new Set(collabModule.api).size).toBe(collabModule.api!.length)
  })
})
