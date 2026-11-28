import type { ArtifactAppInstall } from "@/types/artifact-app/install"
import type { ContextTurnContext } from "@/lib/modules/manifest-types"

jest.mock("./installs", () => ({ currentInstalls: jest.fn(), refreshInstalls: jest.fn() }))
jest.mock("./data", () => ({ readAppDataEntries: jest.fn() }))
jest.mock("@/stores/artifact/artifact-store", () => ({
  useArtifactStore: { getState: jest.fn(() => ({ artifacts: {} })) },
}))
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { readAppDataEntries } from "./data"
import { currentInstalls, refreshInstalls } from "./installs"
import { contributions, describeEntries, describeShape } from "./context"

const install = (artifactId: string, sessionId: string) =>
  ({
    installId: `i-${artifactId}`,
    artifactId,
    sessionId,
    displayName: `App ${artifactId}`,
  }) as ArtifactAppInstall

const produce = (sessionId?: string) =>
  contributions[0].produce({
    session: sessionId ? { id: sessionId } : undefined,
  } as unknown as ContextTurnContext)

describe("describeShape", () => {
  it("names types, never values", () => {
    expect(describeShape("secret")).toBe("string")
    expect(describeShape(3)).toBe("number")
    expect(describeShape(null)).toBe("null")
    expect(describeShape([])).toBe("array")
    expect(describeShape({})).toBe("{}")
    expect(describeShape([{ text: "buy milk", done: false }])).toBe(
      "array<{done: boolean, text: string}>"
    )
    expect(describeShape([1, "a", true, null])).toBe("array<number | string | boolean>")
  })

  it("stops at depth and width", () => {
    expect(describeShape({ a: { b: { c: { d: 1 } } } })).toBe("{a: {b: {c: {…}}}}")
    const wide = Object.fromEntries(
      Array.from({ length: 14 }, (_, i) => [`k${String(i).padStart(2, "0")}`, 1])
    )
    expect(describeShape(wide)).toMatch(/k11: number, …}$/)
  })
})

describe("describeEntries", () => {
  it("looks inside strings localStorage wrote as JSON", () => {
    expect(
      describeEntries([
        ["todos", '[{"text":"buy milk"}]'],
        ["theme", "dark"],
      ])
    ).toBe('"todos": string holding JSON array<{text: string}>; "theme": string')
    expect(describeEntries([])).toBe("nothing saved yet")
    expect(describeEntries([["n", "42"]])).toBe('"n": string')
  })
})

describe("the installed contribution", () => {
  beforeEach(() => {
    ;(currentInstalls as jest.Mock).mockReset()
    ;(refreshInstalls as jest.Mock).mockReset().mockResolvedValue(undefined)
    ;(readAppDataEntries as jest.Mock)
      .mockReset()
      .mockResolvedValue([["todos", [{ text: "private" }]]])
  })

  it("gates on PII and runs every turn", () => {
    expect(contributions[0]).toMatchObject({ id: "installed", cache: "turn", pii: "gate" })
  })

  it("describes the conversation's installed apps without their values", async () => {
    ;(currentInstalls as jest.Mock).mockReturnValue([install("a1", "s1"), install("a2", "s2")])
    ;(useArtifactStore.getState as jest.Mock).mockReturnValue({
      artifacts: { a1: { sessionId: "s1", title: "Todo board" } },
    })
    const section = await produce("s1")
    expect(section?.sources).toEqual(["a1"])
    expect(section?.text).toContain(
      '"Todo board" (artifactId a1): saved keys — "todos": array<{text: string}>'
    )
    expect(section?.text).not.toContain("private")
    expect(section?.text).not.toContain("a2")
  })

  it("follows a source that moved to another conversation", async () => {
    ;(currentInstalls as jest.Mock).mockReturnValue([install("a1", "s1")])
    ;(useArtifactStore.getState as jest.Mock).mockReturnValue({
      artifacts: { a1: { sessionId: "s2" } },
    })
    await expect(produce("s1")).resolves.toBeNull()
    await expect(produce("s2")).resolves.not.toBeNull()
  })

  it("reads the installs first when the view is unknown, and says nothing without any", async () => {
    ;(currentInstalls as jest.Mock).mockReturnValueOnce(null).mockReturnValueOnce([])
    await expect(produce("s1")).resolves.toBeNull()
    expect(refreshInstalls).toHaveBeenCalled()
    await expect(produce()).resolves.toBeNull()
  })
})
