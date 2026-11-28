import type { ArtifactInstallsPort } from "@/types/modules/ports/artifact-installs"

let current: ArtifactInstallsPort | null | undefined
const loadPort = jest.fn(async () => current ?? null)
jest.mock("@/lib/modules/ports", () => ({
  readPort: () => current,
  loadPort: (...args: unknown[]) => loadPort(...(args as [])),
}))

import { isArtifactProtected, protectedAmong } from "./installed-guard"

function port(ids: ReadonlySet<string> | null): ArtifactInstallsPort {
  return {
    protectedArtifactIds: () => ids,
    subscribe: () => () => undefined,
    findInstalls: async () => [],
    uninstallForDeletion: async () => undefined,
    confirmAgentDeletion: async () => "kept",
    requestPublish: () => undefined,
    canPublish: () => false,
    publishReviewed: async () => "dialog",
  }
}

beforeEach(() => {
  loadPort.mockClear()
})

describe("installed-guard", () => {
  it("protects nothing without a provider", () => {
    current = null
    expect(isArtifactProtected("a")).toBe(false)
  })

  it("starts loading the provider on first use and protects nothing meanwhile", () => {
    current = undefined
    expect(isArtifactProtected("a")).toBe(false)
    expect(loadPort).toHaveBeenCalledWith("artifact-installs")
  })

  it("keeps every Artifact while the installed set is unknown", () => {
    current = port(null)
    expect(isArtifactProtected("a")).toBe(true)
  })

  it("protects exactly the installed Artifacts", () => {
    current = port(new Set(["a", "c"]))
    expect(isArtifactProtected("a")).toBe(true)
    expect(isArtifactProtected("b")).toBe(false)
    expect([...protectedAmong(["a", "b", "c"])]).toEqual(["a", "c"])
  })
})
