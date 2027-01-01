jest.mock("@/components/chat/markdown-renderer", () => ({
  MarkdownRenderer: ({
    content,
    untrusted,
    documentAssets,
  }: {
    content: string
    untrusted?: boolean
    documentAssets: { renderMedia: (media: { src: string; alt?: string }) => React.ReactNode }
  }) => (
    <div data-testid="markdown" data-untrusted={untrusted}>
      {content}
      {documentAssets.renderMedia({ src: "https://img.example/x.png", alt: "a shot" })}
    </div>
  ),
}))

import { render, screen } from "@testing-library/react"
import { PullRequestCommentBody } from "./pull-request-comment"
import { aComment } from "./test-fixtures"

it("shows someone else's words as untrusted, and their images as links", () => {
  render(<PullRequestCommentBody comment={aComment()} verdict={<b>Approved</b>} />)
  const markdown = screen.getByTestId("markdown")
  expect(markdown).toHaveAttribute("data-untrusted", "true")
  expect(markdown.querySelector("img")).toBeNull()
  expect(screen.getByRole("link", { name: "a shot" })).toHaveAttribute(
    "href",
    "https://img.example/x.png"
  )
  expect(screen.getByTestId("pull-request-comment")).toHaveTextContent(/^bobApproved/)
  expect(screen.getByTestId("pull-request-comment").querySelector("time")).toHaveAttribute(
    "dateTime",
    "2027-01-01T10:00:00Z"
  )
})

it("leaves out a time GitHub did not give", () => {
  render(<PullRequestCommentBody comment={aComment({ createdAt: "" })} />)
  expect(screen.getByTestId("pull-request-comment").querySelector("time")).toBeNull()
})
