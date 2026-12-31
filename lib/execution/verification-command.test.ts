import { checkResultOf, isRefusalText, verificationOf } from "./verification-command"

it.each([
  ["pnpm test -- lib/a.test.ts", "pnpm test -- lib/a.test.ts"],
  ["pnpm lint:i18n", "pnpm lint:i18n"],
  ["pnpm -s typecheck", "pnpm -s typecheck"],
  ["cd web && CI=1 npx jest a", "npx jest a"],
  ["cargo clippy --all", "cargo clippy --all"],
  ["python -m pytest tests/", "python -m pytest tests/"],
  ["rtk tsc", "tsc"],
  ["./gradlew :app:test", "./gradlew :app:test"],
])("finds the check in %s", (command, own) => {
  expect(verificationOf(command)).toEqual({ command: own, exitStatus: "own" })
})

it.each(["ls test", "git commit -m 'run pnpm test'", "cat jest.config.ts", "echo build", ""])(
  "finds none in %s",
  (command) => {
    expect(verificationOf(command)).toBeNull()
  }
)

it("knows whose exit status the shell reports", () => {
  expect(verificationOf("pnpm test > out.log 2>&1")).toEqual({
    command: "pnpm test",
    exitStatus: "own",
  })
  expect(verificationOf("pnpm test 2>&1 | tail -20")).toEqual({
    command: "pnpm test",
    exitStatus: "hidden",
  })
  expect(verificationOf("pnpm test; echo done")?.exitStatus).toBe("hidden")
  expect(verificationOf("pnpm test || true")?.exitStatus).toBe("hidden")
  expect(verificationOf("pnpm test && git status")?.exitStatus).toBe("success-only")
})

it("takes the last check of several", () => {
  expect(verificationOf("pnpm lint && pnpm test")?.command).toBe("pnpm test")
})

describe("how a check went", () => {
  const own = { exitStatus: "own" as const }
  const chained = { exitStatus: "success-only" as const }
  const hidden = { exitStatus: "hidden" as const }

  it("believes its own exit status, and the failures it printed", () => {
    expect(checkResultOf(own, { ok: true })).toBe("passed")
    expect(checkResultOf(own, { ok: false })).toBe("failed")
    expect(checkResultOf(own, { ok: true, printedFailures: 2 })).toBe("failed")
    // Every test passed and the command still failed: a coverage limit, for one.
    expect(checkResultOf(own, { ok: false, printedFailures: 0 })).toBe("failed")
  })

  it("does not guess when another command answered for it", () => {
    expect(checkResultOf(chained, { ok: true })).toBe("passed")
    expect(checkResultOf(chained, { ok: false })).toBe("unclear")
    expect(checkResultOf(hidden, { ok: true })).toBe("unclear")
    expect(checkResultOf(hidden, { ok: true, printedFailures: 1 })).toBe("failed")
    expect(checkResultOf(hidden, { ok: false, printedFailures: 0 })).toBe("passed")
  })
})

it.each([
  ["The user rejected this command.", true],
  ["Denied by policy", true],
  ['A person reviewed the request to use tool "Bash" and denied it (not now).', true],
  ['Tool "Bash" needs a human approval.', true],
  ["bash: ./run.sh: Permission denied", false],
  ["1 test failed", false],
])("tells a refused call from a failed one: %s", (text, refused) => {
  expect(isRefusalText(text)).toBe(refused)
})
