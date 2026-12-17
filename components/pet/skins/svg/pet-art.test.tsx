import { render } from "@testing-library/react"
import { Joint, Shell, ink, useArtMotion, type ArtMotion } from "./pet-art"

it("rotates a shaded part around its drawn hinge, outside its bounding-box center", () => {
  const { container } = render(
    <svg>
      <Joint part="tail" x={72} y={74}>
        <Shell
          part="tail"
          d="M72 74 Q81 65 80 60Z"
          fill="#ffe59d"
          ids={{ shade: "shade", shine: "shine" }}
        />
      </Joint>
    </svg>
  )
  const tail = container.querySelector('[data-joint="tail"]')!
  expect(tail).toHaveStyle({ transformOrigin: "72px 74px", transformBox: "view-box" })
  const paths = Array.from(tail.querySelectorAll("path"))
  expect(paths.map((path) => path.getAttribute("fill"))).toEqual([
    "#ffe59d",
    "url(#shade)",
    "url(#shine)",
    "none",
  ])
  expect(new Set(paths.map((path) => path.getAttribute("d"))).size).toBe(1)
  expect(paths.at(-1)).toHaveAttribute("stroke", ink)
})

function Tail({ motion }: { motion?: ArtMotion }) {
  const ref = useArtMotion("cat", "none", motion)
  return (
    <svg>
      <g ref={ref}>
        <Joint part="tail" x={70} y={78}>
          <path d="M70 78 L90 56" />
        </Joint>
      </g>
    </svg>
  )
}

it("keeps a live track on rerender, cancels on interruption, pause and unmount", () => {
  const original = Object.getOwnPropertyDescriptor(SVGElement.prototype, "animate")
  const cancel = jest.fn()
  const animate = jest.fn(() => ({ cancel }))
  Object.defineProperty(SVGElement.prototype, "animate", { configurable: true, value: animate })
  try {
    const idle: ArtMotion = { pose: "idle", durationSec: 3.2, loop: true }
    const { container, rerender, unmount } = render(<Tail motion={idle} />)
    expect(animate).toHaveBeenCalledWith(expect.any(Array), {
      duration: 3200,
      iterations: Infinity,
    })
    rerender(<Tail motion={{ ...idle }} />)
    expect(animate).toHaveBeenCalledTimes(1)
    const offset = "matrix(1, 0, 0, 1, 3, 5)"
    container.querySelector<SVGGElement>('[data-joint="tail"]')!.style.transform = offset
    rerender(<Tail motion={{ pose: "wave", durationSec: 0.9, loop: false }} />)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(animate).toHaveBeenCalledWith(expect.any(Array), { duration: 900, iterations: 1 })
    expect(animate).toHaveBeenCalledWith(
      [{ transform: offset }, { transform: "none" }],
      expect.objectContaining({ composite: "add", duration: 135 })
    )
    rerender(<Tail />)
    expect(cancel).toHaveBeenCalledTimes(animate.mock.calls.length)
    rerender(<Tail motion={idle} />)
    unmount()
    expect(cancel).toHaveBeenCalledTimes(animate.mock.calls.length)
  } finally {
    if (original) Object.defineProperty(SVGElement.prototype, "animate", original)
    else Reflect.deleteProperty(SVGElement.prototype, "animate")
  }
})
