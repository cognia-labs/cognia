import { PEER_MATERIALS_MAX, PEER_MATERIALS_MAX_BYTES } from "./contract"
import { peerMaterials } from "./send"

// The send itself is tested on real tables, with what follows it, in
// `requests.test.ts`.
describe("materials", () => {
  it("measures and hashes what is handed over", () => {
    expect(peerMaterials([{ name: " a.md ", content: "é" }])).toEqual([
      {
        name: "a.md",
        mimeType: "text/plain",
        bytes: 2,
        hash: expect.stringMatching(/^[0-9a-f]{64}$/),
        content: "é",
      },
    ])
    expect(peerMaterials([])).toEqual([])
  })

  it("needs a name to read each one by", () => {
    expect(peerMaterials([{ name: " ", content: "x" }])).toBe("invalid")
    expect(
      peerMaterials([
        { name: "a", content: "x" },
        { name: "a ", content: "y" },
      ])
    ).toBe("invalid")
  })

  it("is bounded in number and together in size", () => {
    const many = Array.from({ length: PEER_MATERIALS_MAX + 1 }, (_, i) => ({
      name: `${i}`,
      content: "x",
    }))
    expect(peerMaterials(many)).toBe("too_large")
    const half = "x".repeat(PEER_MATERIALS_MAX_BYTES / 2 + 1)
    expect(peerMaterials([{ name: "a", content: half }])).toHaveLength(1)
    expect(
      peerMaterials([
        { name: "a", content: half },
        { name: "b", content: half },
      ])
    ).toBe("too_large")
  })
})
