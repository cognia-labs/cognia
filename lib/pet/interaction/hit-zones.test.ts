/** @jest-environment jsdom */
import { reactionForZone, resolveSvgHit, resolveHitZone, type PetHitZone } from "./hit-zones"

const regions = { tail: [0.68, 0.55, 1, 1] } as const
const SIZE = 100 // 1px == 0.01 normalized

it("selects a supported generic pet reaction when a model has no named zone motion", () => {
  expect(reactionForZone("belly", ["tickle", "petted"])).toBe("tickle")
  expect(reactionForZone("belly", ["petted"])).toBe("petted")
  expect(reactionForZone("belly", ["wave"])).toBeNull()
})

describe("resolveHitZone", () => {
  it("classifies the top band as the head", () => {
    expect(resolveHitZone(50, 10, SIZE)).toBe("head")
    expect(resolveHitZone(50, 39, SIZE)).toBe("head")
  })

  it("classifies the lower-right as the tail (facing right)", () => {
    expect(resolveHitZone(80, 70, SIZE, "right", regions)).toBe("tail")
    expect(resolveHitZone(80, 70, SIZE)).toBe("body")
  })

  it("classifies the lower-center as the belly", () => {
    expect(resolveHitZone(50, 70, SIZE)).toBe("belly")
  })

  it("falls back to body for the mid sides", () => {
    expect(resolveHitZone(10, 50, SIZE)).toBe("body")
  })

  it("mirrors X when facing left so the tail stays on the pet's tail side", () => {
    // The same screen point (left side) is the tail when the art is mirrored.
    expect(resolveHitZone(20, 70, SIZE, "left", regions)).toBe("tail")
    // And the right screen-side mirrors to the pet's left → body, not tail.
    expect(resolveHitZone(80, 70, SIZE, "left", regions)).toBe("body")
  })

  it("respects the exact head boundary at 0.40", () => {
    expect(resolveHitZone(50, 40, SIZE)).not.toBe("head") // 0.40 is no longer head
  })

  it("rejects empty and out of bounds clicks", () => {
    expect(resolveHitZone(-50, -50, SIZE)).toBeNull()
    expect(resolveHitZone(10, 10, 0)).toBeNull()
  })
  it("uses the actual illustrated part, including a left tail or no tail", () => {
    const root = document.createElement("div")
    root.innerHTML =
      '<svg><ellipse data-pet-part="shadow"/><g data-pet-part="body"><path id="side"/><g data-joint="tail"><path id="snail"/></g><path data-pet-part="belly"/><g data-joint="head"><circle/></g></g></svg>'
    const hit = (selector: string) => resolveSvgHit(root.querySelector(selector)!)
    expect(hit("svg")).toBeNull()
    expect(hit("ellipse")).toBeNull()
    expect(hit("#snail")).toBe("tail")
    expect(hit("#side")).toBe("body")
    expect(hit("circle")).toBe("head")
    expect(hit('[data-pet-part="belly"]')).toBe("belly")
  })
})

describe("reactionForZone", () => {
  it("maps each zone to a distinct one-shot", () => {
    const map: Record<PetHitZone, ReturnType<typeof reactionForZone>> = {
      head: reactionForZone("head"),
      body: reactionForZone("body"),
      belly: reactionForZone("belly"),
      tail: reactionForZone("tail"),
    }
    expect(map).toEqual({ head: "love", body: "petted", belly: "tickle", tail: "surprised" })
  })
})
