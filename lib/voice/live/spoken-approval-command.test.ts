import { commandAllowedByVoice, namesSecret, staysInFolder } from "./spoken-approval-command"

const folder = "/repo/work"

describe("commandAllowedByVoice", () => {
  it.each([
    "ls -la src",
    "cat README.md | head -20",
    "tail -n 50 /repo/work/log.txt",
    "rg -n 'foo.*bar' src",
    "grep -n todo src/a.ts",
    "cd packages/web && pnpm test 2>&1 | tail -30",
    "pnpm test -- a.test.ts",
    "npm run test:e2e",
    "yarn lint",
    "bun run type-check",
    "pnpm exec jest src/a.test.ts",
    "npx -y tsc --noEmit",
    "npx playwright test",
    "python -m pytest tests",
    "cargo test --workspace",
    "go vet",
    "eslint src > /dev/null",
    "git status",
    "git diff HEAD~1 -- src/a.ts",
    "git log --oneline --format=%h",
    "git branch --show-current",
    "git add src/a.ts && git commit -m 'fix: the reader'",
  ])("may allow %s", (command) => {
    expect(commandAllowedByVoice(command, folder)).toBe(true)
  })

  it.each([
    // Secrets.
    "cat .env",
    "cat .en?",
    "cat .{env,x}",
    "cat .e\\nv",
    "cat < .env",
    "head -c 100 ~/.ssh/id_rsa",
    "cat certs/server.pem",
    "git show HEAD:.env",
    "grep -r KEY",
    "grep --recursive KEY",
    "rg --hidden KEY",
    "rg -uu KEY",
    "rg KEY .git",
    "printenv",
    "env",
    "echo $OPENAI_API_KEY",
    'echo "$OPENAI_API_KEY"',
    "echo $(cat .env)",
    "echo `cat .env`",
    // Outside the folder.
    "cat /etc/passwd",
    "cat ../other/a.ts",
    "cat -- /repo/work-2/a.ts",
    "cd && ls",
    "cd - && ls",
    "rg -f/etc/passwd x",
    // Deletes or cannot be undone.
    "rm a",
    "find . -name a -delete",
    "git checkout -- .",
    "git stash clear",
    "git branch -D old",
    "git branch new",
    "git reset --hard",
    "git commit --amend",
    "git commit -anm x",
    "npx rimraf dist",
    "echo x > a.ts",
    // Sends or publishes.
    "git push",
    "curl https://example.com",
    "gh pr create",
    "npm publish",
    "pnpm run deploy",
    "pnpm run build:push",
    "node scripts/send-newsletter.js",
    // Runs any code.
    "node -e 'process.exit()'",
    "python -c 'print(1)'",
    "python -m http.server",
    "sh -c ls",
    "npx some-package",
    "./cat a",
    "/tmp/git status",
    "NODE_OPTIONS=--require=./a.js pnpm test",
    "sudo ls",
    "rg --pre ./a x",
    "git -c core.pager=a log",
    "git diff --output=a",
    "go test -exec a",
    "pnpm install",
    "",
  ])("needs a click for %s", (command) => {
    expect(commandAllowedByVoice(command, folder)).toBe(false)
  })
})

it("tells a path in the folder from one outside it", () => {
  expect(staysInFolder("src/a.ts", undefined)).toBe(true)
  expect(staysInFolder("/repo/work", folder)).toBe(true)
  expect(staysInFolder("/repo/work/a", undefined)).toBe(false)
  expect(staysInFolder("src/../../a", folder)).toBe(false)
})

it("knows a secret by its file and by its folder", () => {
  expect(namesSecret("app/.env.local")).toBe(true)
  expect(namesSecret(".ssh")).toBe(true)
  expect(namesSecret("src/keyboard.ts")).toBe(false)
})
