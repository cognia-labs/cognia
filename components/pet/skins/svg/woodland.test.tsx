import { render } from "@testing-library/react"
import type { ArtProps } from "./pet-art"
import { Capybara, Cat, Chonk, Dragon, Fox, Rabbit } from "./woodland"

const props: ArtProps = {
  ids: { shade: "shade", shine: "shine" },
  p: "#aeaff7",
  s: "#e1e3ff",
  a: "#645fee",
  face: <g data-pet-part="eyes" />,
  hat: <g data-pet-part="hat" />,
}

describe("woodland pet drawings", () => {
  it("uses different head and torso outlines while retaining the rolled colors and mounted face", () => {
    const torsos = new Set<string | null>()
    const heads = new Set<string | null>()
    for (const Animal of [Cat, Chonk, Fox, Dragon, Rabbit, Capybara]) {
      const { container, unmount } = render(
        <svg>
          <Animal {...props} />
        </svg>
      )
      for (const color of [props.p, props.s, props.a]) {
        expect(container.querySelector(`[fill="${color}"]`)).toBeInTheDocument()
      }
      const head = container.querySelector('[data-joint="head"]')
      expect(head?.querySelector('[data-pet-part="hat"]')).toBeInTheDocument()
      expect(head?.querySelector('[data-pet-part="eyes"]')).toBeInTheDocument()
      const outline = head?.querySelector('[data-pet-part="head"]')
      expect(outline).toHaveAttribute("d")
      heads.add(outline!.getAttribute("d"))
      const torso = container.querySelector('[data-pet-part="torso"]')
      expect(torso).toHaveAttribute("d")
      torsos.add(torso!.getAttribute("d"))
      unmount()
    }
    expect(torsos.size).toBe(6)
    expect(heads.size).toBe(6)
  })

  it("swaps the spa orange for the selected hat without stacking them", () => {
    const { container, rerender } = render(
      <svg>
        <Capybara {...props} hat={null} />
      </svg>
    )
    expect(container.querySelector('[data-pet-part="orange"]')).toBeInTheDocument()
    rerender(
      <svg>
        <Capybara {...props} />
      </svg>
    )
    expect(container.querySelector('[data-pet-part="orange"]')).toBeNull()
    expect(container.querySelector('[data-pet-part="hat"]')).toBeInTheDocument()
  })

  it("lets the dragon fly and gesture independently", () => {
    const { container } = render(
      <svg>
        <Dragon {...props} />
      </svg>
    )
    for (const joint of ["wingL", "wingR", "armL", "armR", "tail"]) {
      expect(container.querySelector(`[data-joint="${joint}"] path`)).toBeInTheDocument()
    }
  })
})
