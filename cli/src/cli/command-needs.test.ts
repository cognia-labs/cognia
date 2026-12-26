/** @jest-environment node */
import { commandNeeds } from "./command-needs"

describe("commandNeeds", () => {
  test.each([
    [["--version"]],
    [["version"]],
    [["--help"]],
    [["help"]],
    [["chat", "--help"]],
    [["run", "-h"]],
    [["issues", "--help"]],
  ])("%j is answered from the command line", (argv) => {
    expect(commandNeeds(argv, true)).toBe("nothing")
  })

  test("a bare call opens the chat on a terminal and prints the help elsewhere", () => {
    expect(commandNeeds([], true)).toBe("host-runtime")
    expect(commandNeeds([], false)).toBe("nothing")
  })

  // The words of a prompt are not options: `-- --help` asks the model.
  test.each([
    [["run", "hi"]],
    [["run", "--", "--help"]],
    [["-p", "hi"]],
    [["-p", "--", "serve"]],
    [["worker", "daemon", "status"]],
    [["config", "path"]],
    [["issues", "list"]],
    [["isues"]],
  ])("%j starts without the host runtime", (argv) => {
    expect(commandNeeds(argv, true)).toBe("network")
  })

  test.each([[["chat"]], [["serve"]], [["resume"]], [["eval", "run"]], [["provider", "list"]]])(
    "%j gets the host runtime first",
    (argv) => {
      expect(commandNeeds(argv, false)).toBe("host-runtime")
    }
  )
})
