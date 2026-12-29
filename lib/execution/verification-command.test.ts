import { verificationOf } from "./verification-command"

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
