jest.mock("@/lib/git/commands", () => ({ gitCommitSignature: jest.fn() }))
let mockCan = true
jest.mock("@/hooks/git/use-git-can", () => ({ useGitCan: () => () => mockCan }))

import { act, render, screen } from "@testing-library/react"
import { gitCommitSignature } from "@/lib/git/commands"
import type { GitCommitSignature, GitSignatureState } from "@cognia/plugin-contract/types/git/index"
import { CommitSignature, SignatureLabel } from "./commit-signature"

const readMock = jest.mocked(gitCommitSignature)

const signature = (extra: Partial<GitCommitSignature> = {}): GitCommitSignature => ({
  state: "good",
  format: "ssh",
  signer: "ada@example.com",
  key: "SHA256:abc",
  ...extra,
})

beforeEach(() => {
  mockCan = true
  readMock.mockReset()
})

describe("SignatureLabel", () => {
  it.each<[GitSignatureState, RegExp]>([
    ["good", /^Signed by ada@example\.com$/],
    ["untrusted", /not trusted here/],
    ["expired", /expired/],
    ["revoked", /revoked/],
    ["bad", /does not match/],
    ["unverifiable", /cannot be checked here/],
  ])("never calls a %s signature more than it is", (state, text) => {
    render(<SignatureLabel signature={signature({ state })} />)
    expect(screen.getByTestId("signature")).toHaveTextContent(text)
    expect(screen.getByTestId("signature")).toHaveAttribute("title", "SSH · SHA256:abc")
  })

  it("names the key where there is no signer, and neither where there is none", () => {
    const { rerender } = render(<SignatureLabel signature={signature({ signer: null })} />)
    expect(screen.getByTestId("signature")).toHaveTextContent("Signed by SHA256:abc")
    rerender(
      <SignatureLabel
        signature={signature({ state: "unverifiable", signer: null, key: null, format: null })}
      />
    )
    expect(screen.getByTestId("signature")).toHaveTextContent("Signed, cannot be checked here")
    expect(screen.getByTestId("signature")).not.toHaveAttribute("title")
  })
})

describe("CommitSignature", () => {
  it("shows the signature of a signed commit", async () => {
    readMock.mockResolvedValue(signature())
    render(<CommitSignature rootDir="/r" sha="abc" />)
    await act(async () => {})
    expect(readMock).toHaveBeenCalledWith("/r", "abc")
    expect(screen.getByTestId("signature")).toBeInTheDocument()
  })

  it("leaves out a commit without one, and one that could not be asked about", async () => {
    readMock.mockResolvedValue(signature({ state: "none" }))
    const { container, rerender } = render(<CommitSignature rootDir="/r" sha="abc" />)
    await act(async () => {})
    expect(container).toBeEmptyDOMElement()
    mockCan = false
    rerender(<CommitSignature rootDir="/r" sha="def" />)
    await act(async () => {})
    expect(readMock).toHaveBeenCalledTimes(1)
    expect(container).toBeEmptyDOMElement()
  })
})
