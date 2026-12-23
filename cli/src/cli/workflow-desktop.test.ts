import { desktopBinding, mapDesktopFrame } from "./workflow-desktop"

const shell = { sessionId: "c", squadId: "t" }
const host = { sessionId: "private", squadId: "team" }
test("rejects a team without members and a mismatched session", () => {
  const binding = {
    ...shell,
    kind: "bind",
    squad: true,
    team: {
      name: "Check",
      objective: "Compare",
      members: [{ name: "One", task: "Read", instructions: "Read only" }],
    },
  }
  expect(desktopBinding.parse(binding)).toEqual(binding)
  expect(() =>
    desktopBinding.parse({ ...binding, team: { ...binding.team, members: [] } })
  ).toThrow()
  expect(() =>
    desktopBinding.parse({
      ...binding,
      team: { ...binding.team, objective: "Email user@example.com" },
    })
  ).toThrow()
  expect(() => desktopBinding.parse({ sessionId: "../", kind: "bind", squad: false })).toThrow()
  expect(() => mapDesktopFrame({ kind: "turn", sessionId: "another" }, shell, host)).toThrow()
  expect(() => mapDesktopFrame({ kind: "turn", ...shell }, shell, { sessionId: "other" })).toThrow()
})
test("maps both the stream and its Squad card without changing model content", () => {
  const msg = {
    parts: [
      { type: "squad-run", squadId: "team", runId: "r" },
      { type: "text", text: "private" },
    ],
  }
  expect(
    mapDesktopFrame({ ...host, kind: "transcript", messages: [msg] }, host, shell)
  ).toMatchObject({
    ...shell,
    messages: [{ parts: [{ squadId: "t", runId: "r" }, { text: "private" }] }],
  })
  expect(msg.parts[0].squadId).toBe("team")
})
