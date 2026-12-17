import { render, screen } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { usePathname } from "next/navigation"
import { AppFrame } from "./app-frame.dev"

jest.mock("next/navigation", () => ({ usePathname: jest.fn() }))
jest.mock("next-themes", () => ({
  ThemeProvider: ({ children }: React.PropsWithChildren) => children,
}))
jest.mock("@/components/ui/loading-states", () => ({
  PageLoading: ({ milestone }: { milestone: string }) => <p>{milestone}</p>,
}))
jest.mock("./app-frame", () => ({
  AppFrame: ({ children }: React.PropsWithChildren) => <main>{children}</main>,
}))

it("hydrates the account gate before mounting the full browser frame", async () => {
  jest.mocked(usePathname).mockReturnValue("/")
  const view = <AppFrame>workspace</AppFrame>
  const container = document.body.appendChild(document.createElement("div"))
  container.innerHTML = renderToString(view)
  expect(container).toHaveTextContent("accounts")
  expect(container).not.toHaveTextContent("workspace")
  const onRecoverableError = jest.fn()
  render(view, { container, hydrate: true, onRecoverableError })
  expect(await screen.findByRole("main")).toHaveTextContent("workspace")
  expect(screen.queryByText("accounts")).not.toBeInTheDocument()
  expect(onRecoverableError).not.toHaveBeenCalled()
})

it("keeps secondary windows free of the workspace loading screen", async () => {
  jest.mocked(usePathname).mockReturnValue("/pet-overlay")
  const view = <AppFrame>overlay</AppFrame>
  expect(renderToString(view)).toBe("")
  render(view)
  expect(await screen.findByRole("main")).toHaveTextContent("overlay")
})
