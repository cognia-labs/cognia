import { render, screen } from "@testing-library/react"
import type { ReactNode } from "react"
import { StaticDocsLayout } from "./docs-layout"

jest.mock(
  "collections/docs-navigation.json",
  () => ({
    en: { name: "English docs", children: [] },
    zh: { name: "中文文档", children: [] },
  }),
  { virtual: true }
)

jest.mock("fumadocs-ui/layouts/docs", () => ({
  DocsLayout: ({ tree, children }: { tree: { name: string }; children: ReactNode }) => (
    <>
      <nav aria-label={tree.name} />
      {children}
    </>
  ),
}))

it("renders the document and selects the bundled navigation for its locale", () => {
  const { rerender } = render(
    <StaticDocsLayout lang="en" options={{}}>
      <h1>Getting started</h1>
    </StaticDocsLayout>
  )

  expect(screen.getByRole("navigation", { name: "English docs" })).toBeTruthy()
  expect(screen.getByRole("heading", { name: "Getting started" })).toBeTruthy()

  rerender(
    <StaticDocsLayout lang="zh" options={{}}>
      <h1>快速开始</h1>
    </StaticDocsLayout>
  )

  expect(screen.getByRole("navigation", { name: "中文文档" })).toBeTruthy()
  expect(screen.getByRole("heading", { name: "快速开始" })).toBeTruthy()
})
