import { render } from "@testing-library/react"
import { PetBody } from "./pet-body"
import type { PetBones } from "@cognia/plugin-contract/types/pet/index"

const species = ["duck", "owl", "penguin", "turtle", "axolotl", "octopus"] as const

function draw(kind: (typeof species)[number], hat: PetBones["hat"] = "crown") {
  const bones: PetBones = {
    species: kind,
    rarity: "common",
    stars: 1,
    eyes: "dot",
    hat,
    shiny: false,
    bodyType: "round",
    palette: { primary: "#aabbee", secondary: "#ddeeff", accent: "#443388" },
    stats: { debugging: 1, patience: 1, chaos: 1, wisdom: 1, snark: 1 },
  }
  return render(
    <svg>
      <PetBody bones={bones} />
    </svg>
  ).container
}

describe("coastal pet art", () => {
  it("uses a different body contour for each species", () => {
    const paths = species.map((kind) => {
      const shape = draw(kind).querySelector('[data-pet-part="torso"]')
      expect(shape).toHaveAttribute("d")
      return shape?.getAttribute("d")
    })
    expect(new Set(paths).size).toBe(species.length)
  })

  it.each(species)("keeps the %s hat attached to its articulated head", (kind) => {
    expect(draw(kind).querySelector('[data-joint="head"] [data-hat="crown"]')).toBeInTheDocument()
  })

  it.each(["duck", "turtle"] as const)("lets a hat replace the %s crest", (kind) => {
    expect(
      draw(kind, "none").querySelector('[data-joint="head"] [data-joint="crest"] path')
    ).toBeInTheDocument()
    expect(draw(kind).querySelector('[data-joint="crest"]')).toBeNull()
  })

  it.each(["octopus", "axolotl"] as const)("draws the %s waving arm over the head", (kind) => {
    const pet = draw(kind)
    const head = pet.querySelector('[data-joint="head"]')
    const arm = pet.querySelector('[data-joint="armR"]')
    if (!head || !arm) throw new Error("Missing articulated head or waving arm")
    expect(head.compareDocumentPosition(arm)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it.each(["duck", "owl", "penguin"] as const)(
    "gives %s wings separate pivots and a beak",
    (kind) => {
      const pet = draw(kind)
      expect(pet.querySelector('[data-face="beak"]')).toBeInTheDocument()
      for (const wing of ["wingL", "wingR"]) {
        expect(
          pet.querySelector(`[data-arms="wings"] [data-joint="${wing}"] path`)
        ).toBeInTheDocument()
      }
    }
  )

  it("moves both axolotl gill fans with the head, independently of the tail", () => {
    const pet = draw("axolotl")
    expect(
      pet.querySelectorAll('[data-joint="head"] [data-ears="gills"] [data-joint]')
    ).toHaveLength(2)
    expect(pet.querySelector('[data-joint="tail"]')).toBeInTheDocument()
  })

  it("keeps the turtle's carapace separate from the moving head", () => {
    const pet = draw("turtle")
    const shell = pet.querySelector('[data-feature="shell"]')
    expect(shell).toBeInTheDocument()
    expect(shell?.closest('[data-joint="head"]')).toBeNull()
  })

  it("articulates all eight tentacles without turning the octopus into a walking pet", () => {
    const pet = draw("octopus")
    expect(pet.querySelectorAll('[data-pet-part="tentacles"] [data-joint]')).toHaveLength(8)
    expect(pet.querySelector("[data-feet]")).toBeNull()
  })
})
