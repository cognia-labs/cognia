import { render } from "@testing-library/react"
import { accountRow } from "@/lib/integrations/github-test-support"
import { AccountAvatar, GithubIdenticon, integrationBrand } from "./account-avatar"

const pattern = (login: string) => {
  const { container } = render(<GithubIdenticon login={login} />)
  return container.innerHTML
}

it("draws the same pattern for the same person and another for the next one", () => {
  expect(pattern("Octocat")).toBe(pattern("octocat"))
  expect(pattern("octocat")).not.toBe(pattern("hubot"))
})

it("asks no other host for a picture of a GitHub account", () => {
  const { container } = render(<AccountAvatar group={{ account: accountRow("octo") }} size={32} />)
  expect(container.querySelector("img")).toBeNull()
  expect(container.querySelector("rect")).toHaveAttribute("rx", "4")
})

it("shows Apps square, and any other service by its own mark", () => {
  const app = accountRow("acme", { providerId: "github-app" })
  expect(
    render(<AccountAvatar group={{ account: app }} size={32} />).container.querySelector("rect")
  ).toHaveAttribute("rx", "1.9")
  expect(integrationBrand("feishu-calendar")).toBe("feishu")
  expect(integrationBrand("tracker", "github")).toBe("github")
  expect(integrationBrand("nobody-knows")).toBe("nobody-knows")
})
