jest.mock("./app-frame", () => ({
  AppFrame: function AppFrame() {
    return null
  },
}))

import { AppFrame } from "./app-frame"
import AppLayout from "./layout"

it("mounts every application route inside the application frame", () => {
  const page = <main>route</main>
  const tree = AppLayout({ children: page })
  expect(tree.type).toBe(AppFrame)
  expect(tree.props.children).toBe(page)
})
