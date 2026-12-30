import { render, screen } from "@testing-library/react"
import { appWith, personWith, tokenRow } from "@/lib/integrations/github-test-support"
import { ConditionMark, useConditionText, type ShownCondition } from "./account-condition"

const person = personWith([tokenRow("k1", { kind: "self" })])

function Words({ condition, signedIn }: { condition: ShownCondition; signedIn: boolean }) {
  return <p>{useConditionText()(condition, signedIn ? person : {})}</p>
}

it.each([
  [{ kind: "ok" }, true, "Ready"],
  [{ kind: "refused", count: 2 }, true, "2 tokens refused"],
  [{ kind: "refused", count: 1 }, false, "Sign in again"],
  [{ kind: "no-token" }, true, "No tokens"],
  [{ kind: "removing" }, false, "Being removed"],
] as const)("names %j", (condition, signedIn, words) => {
  render(<Words condition={condition} signedIn={signedIn} />)
  expect(screen.getByText(words)).toBeInTheDocument()
})

it("speaks of a key where the account is an App", () => {
  function AppWords() {
    return <p>{useConditionText()({ kind: "refused", count: 1 }, appWith())}</p>
  }
  render(<AppWords />)
  expect(screen.getByText("Private key refused")).toBeInTheDocument()
})

it("lets something else stand for the words, such as a countdown", () => {
  render(
    <ConditionMark condition={{ kind: "waiting", until: 1 }} text="Waiting">
      <span>9:59 left</span>
    </ConditionMark>
  )
  expect(screen.getByText("9:59 left")).toBeInTheDocument()
  expect(screen.queryByText("Waiting")).not.toBeInTheDocument()
})
