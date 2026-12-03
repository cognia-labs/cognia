jest.mock("./public-frame", () => ({
  PublicFrame: function PublicFrame() {
    return null
  },
}))

import { PublicFrame } from "./public-frame"
import PublicLayout from "./layout"

it("mounts every public document inside the public frame", () => {
  const page = <main>status</main>
  const tree = PublicLayout({ children: page })
  expect(tree.type).toBe(PublicFrame)
  expect(tree.props.children).toBe(page)
})
