import { render } from "@testing-library/react"
import { BlobPet, Cactus, Ghost, Mushroom, Robot, Snail } from "./fantasy"

const palette = { p: "#f3b9f0", s: "#feeef0", a: "#d54880" }
const art = {
  ...palette,
  ids: { shade: "shade", shine: "shine" },
  face: <g data-pet-part="eyes" />,
  hat: <g data-pet-part="hat" />,
}

const characters = [
  { name: "blob", Pet: BlobPet, moving: ["crest", "fringe"] },
  { name: "cactus", Pet: Cactus, moving: ["crest", "armL", "armR"] },
  { name: "mushroom", Pet: Mushroom, moving: ["footL", "footR", "fringe"] },
  { name: "robot", Pet: Robot, moving: ["crest", "armL", "armR", "footL", "footR"] },
  { name: "ghost", Pet: Ghost, moving: ["armL", "armR", "tail"] },
  { name: "snail", Pet: Snail, moving: ["earL", "earR", "tail"] },
]

describe("Fantasy character art", () => {
  it.each(characters)("keeps $name's face and hat on its moving head", ({ Pet, moving }) => {
    const { container } = render(
      <svg>
        <Pet {...art} />
      </svg>
    )
    const head = container.querySelector('[data-joint="head"]')
    expect(head?.querySelector('[data-pet-part="eyes"]')).toBeInTheDocument()
    expect(head?.querySelector('[data-pet-part="hat"]')).toBeInTheDocument()
    for (const part of moving) {
      expect(container.querySelector(`[data-joint="${part}"] path`)).toBeInTheDocument()
    }
    for (const color of Object.values(palette)) {
      expect(container.querySelector(`[fill="${color}"], [stroke="${color}"]`)).toBeInTheDocument()
    }
  })

  it("replaces the ghost's wizard cap when equipping a hat", () => {
    const { container, rerender } = render(
      <svg>
        <Ghost {...art} hat={null} />
      </svg>
    )
    expect(container.querySelector('[data-joint="crest"]')).toBeInTheDocument()
    rerender(
      <svg>
        <Ghost {...art} />
      </svg>
    )
    expect(container.querySelector('[data-joint="crest"]')).not.toBeInTheDocument()
    expect(container.querySelector('[data-pet-part="hat"]')).toBeInTheDocument()
  })

  it("gives every species a distinct body outline even without accessories", () => {
    const outlines = new Set<string>()
    for (const { Pet } of characters) {
      const { container, unmount } = render(
        <svg>
          <Pet {...art} hat={null} face={null} />
        </svg>
      )
      const d = container.querySelector('path[data-pet-part="torso"]')?.getAttribute("d")
      expect(d).toBeTruthy()
      if (d) outlines.add(d)
      unmount()
    }
    expect(outlines.size).toBe(characters.length)
  })
})
