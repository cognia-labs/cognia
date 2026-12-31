import type { PermissionRequestEvent } from "@cognia/agent-config-types"
import {
  approvalContent,
  commandToRate,
  SPOKEN_CONTENT_MAX,
  spokenAnswerAllowed,
  wasNamed,
  wasReadOut,
} from "./spoken-approval"

const ask = (
  toolName: string,
  input: Record<string, unknown>,
  more: Partial<PermissionRequestEvent> = {}
): PermissionRequestEvent => ({
  type: "permission_request",
  sessionId: "s1",
  requestId: "r1",
  toolUseID: "t1",
  toolName,
  input,
  ...more,
})
const cwd = "/repo/work"
const facts = { cwd, lowRiskCommand: true }

describe("spokenAnswerAllowed", () => {
  it.each([
    ["an edit in the folder", ask("Edit", { file_path: "/repo/work/src/a.ts" })],
    ["a new file, named from the folder", ask("Write", { file_path: "docs/a.md" })],
    ["the built-in editor", ask("mcp__cognia-tools__multi_edit", { path: "src/a.ts" })],
    [
      "workspace work outside a sandbox",
      ask("Edit", { file_path: "a.ts" }, { permissionClass: "workspace" }),
    ],
    ["reading a page", ask("WebFetch", { url: "https://example.com/a", prompt: "sum up" })],
    ["a web search", ask("WebSearch", { query: "jest timers" })],
    ["a command of low risk", ask("Bash", { command: "pnpm test -- a.test.ts" })],
    ["the built-in shell", ask("mcp__cognia-tools__bash", { command: "ls -la" })],
  ])("takes a spoken yes for %s", (_name, request) => {
    expect(spokenAnswerAllowed(request, facts)).toBe(true)
  })

  it.each([
    ["a message", ask("mcp__cognia-plugin-tools__im_send", { text: "hi" })],
    ["anything outbound", ask("anything", { path: "a" }, { permissionClass: "outbound" })],
    ["a secret", ask("Edit", { file_path: "a.ts" }, { permissionClass: "secrets" })],
    ["the Host's settings", ask("Edit", { file_path: "a.ts" }, { permissionClass: "hostConfig" })],
    [
      "what a person has to see",
      ask("Edit", { file_path: "a.ts" }, { requiresHumanApproval: true }),
    ],
    ["a per-call tool", ask("Edit", { file_path: "a.ts" }, { requiresPerCallApproval: true })],
    ["a blocked path", ask("Edit", { file_path: "a.ts" }, { blockedPath: "/etc" })],
    ["a file elsewhere", ask("Edit", { file_path: "/etc/hosts" })],
    ["a way out of the folder", ask("Edit", { file_path: "/repo/work/../other/a.ts" })],
    ["a secrets file", ask("Write", { file_path: "/repo/work/.env.local" })],
    ["a secrets file, named from the folder", ask("Write", { file_path: ".env" })],
    ["a private key", ask("Write", { file_path: "certs/server.pem" })],
    ["a git hook", ask("Write", { file_path: ".git/hooks/pre-commit" })],
    ["a page that is a file", ask("WebFetch", { url: "file:///etc/hosts" })],
    ["a command in another folder", ask("Bash", { command: "npm test", cwd: "/repo/other" })],
    ["a command with settings of its own", ask("Bash", { command: "npm test", env: { A: "1" } })],
    [
      "a command outside the sandbox",
      ask("Bash", { command: "npm test", dangerouslyDisableSandbox: true }),
    ],
    [
      "a patch that deletes a file",
      ask("apply_patch", { patch: "--- a/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n" }),
    ],
    ["deleting", ask("mcp__cognia-tools__directory_delete", { path: "src" })],
    ["a push", ask("Bash", { command: "git add a && git push" })],
    ["a removal in a command", ask("Bash", { command: "ls; rm -r build" })],
    ["a find that deletes", ask("Bash", { command: "find . -name a -delete" })],
    ["a write to GitHub", ask("Bash", { command: "gh pr create --fill" })],
    [
      "more than can be followed by ear",
      ask("Bash", { command: `echo ${"a".repeat(SPOKEN_CONTENT_MAX)}` }),
    ],
    ["a click on the screen", ask("perform_action", { action: "click" })],
    ["a tool that says nothing of itself", ask("mystery", {})],
  ])("needs a click for %s", (_name, request) => {
    expect(spokenAnswerAllowed(request, facts)).toBe(false)
  })

  it("needs a click for a command nobody rated, and for work in no known folder", () => {
    expect(spokenAnswerAllowed(ask("Bash", { command: "npm test" }), { cwd })).toBe(false)
    expect(
      spokenAnswerAllowed(ask("Bash", { command: "npm test" }), { lowRiskCommand: true })
    ).toBe(false)
    expect(spokenAnswerAllowed(ask("Edit", { file_path: "a.ts" }), {})).toBe(false)
  })
})

describe("commandToRate", () => {
  it("asks for a rating only where it can change the answer", () => {
    expect(commandToRate(ask("Bash", { command: "npm test" }), cwd)).toEqual({
      command: "npm test",
      cwd,
    })
    expect(commandToRate(ask("Bash", { command: "git push" }), cwd)).toBeNull()
    expect(commandToRate(ask("Edit", { file_path: "a.ts" }), cwd)).toBeNull()
    expect(commandToRate(ask("Bash", { command: "npm test" }), undefined)).toBeNull()
  })

  it("rates it in the folder the command names", () => {
    expect(commandToRate(ask("Bash", { command: "npm test", workdir: `${cwd}/web` }), cwd)).toEqual(
      { command: "npm test", cwd: `${cwd}/web` }
    )
  })
})

describe("approvalContent", () => {
  it.each([
    [ask("mcp__cognia-tools__bash", { command: "npm test" }), { tool: "bash", detail: "npm test" }],
    [
      ask("start_process", { program: "node", args: ["a.js", "--watch"] }),
      { tool: "start_process", detail: "node a.js --watch" },
    ],
    [ask("Bash", { command: "ls", cwd: "/repo" }), { detail: "ls", folder: "/repo" }],
    [ask("Edit", { file_path: "/repo/a.ts" }), { tool: "Edit", detail: "/repo/a.ts" }],
    [ask("WebFetch", { url: "https://a.example" }), { detail: "https://a.example" }],
    [ask("mystery", {}), { tool: "mystery", detail: "" }],
  ])("tells the whole of it", (request, content) => {
    expect(approvalContent(request)).toMatchObject(content)
  })
})

describe("wasNamed", () => {
  const asked = (name: string, app = "Notes") => `click "${name}" in ${app}`
  it.each([
    ["Next page", "Task 1 wants to click “Next page” in Notes. May it?"],
    ["E-mail list", "It would click email list. Okay?"],
    ["下一步", "任务一想点击“下一步”，可以吗？"],
    ["Next", "它想点击Next按钮，可以吗？"],
  ])("hears %s in %s", (name, said) => {
    expect(wasNamed(name, asked(name), said)).toBe(true)
  })

  it.each([
    ["Next page", "Task 1 wants to click the next one in Notes. May it?"],
    ["Next page", "It opens a page, and next it goes on. May it?"],
    ["Open", "The task is still opening Notes. May it?"],
    ["Next", ""],
    ["→", "It clicks an arrow."],
  ])("does not hear %s in %s", (name, said) => {
    expect(wasNamed(name, asked(name), said)).toBe(false)
  })

  it("does not take the application's name for the control's", () => {
    const question = asked("Notes", "Notes")
    expect(wasNamed("Notes", question, "It wants to click something in Notes.")).toBe(false)
    expect(wasNamed("Notes", question, "It wants to click Notes in Notes.")).toBe(true)
  })
})

describe("wasReadOut", () => {
  it.each([
    ["npm test", "Task 1 wants to run npm test. May it?"],
    ["pnpm exec tsc --noEmit", "它想运行 pnpm exec tsc no emit,可以吗?"],
    ["/repo/src/live-voice.ts", "要修改 repo src live voice 点 ts"],
    ["ls", "It wants to run ls."],
    ["今天天气", "它想搜索今天天气,可以吗?"],
  ])("knows %s in %s", (detail, said) => {
    expect(wasReadOut(detail, said)).toBe(true)
  })

  it.each([
    ["npm test", "Task 1 needs your permission. Okay?"],
    ["ls", "It also tells you more."],
    ["npm test", ""],
    ["", "Anything"],
  ])("does not find %s in %s", (detail, said) => {
    expect(wasReadOut(detail, said)).toBe(false)
  })
})
