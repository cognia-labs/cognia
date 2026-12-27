import { desktopPort, desktopTeam } from "./workflow-desktop"

it("builds the desktop binding from the caller's Squad and rejects foreign members", () => {
  const state = {
    teams: {
      team: {
        name: "Review",
        description: "",
        task: "Review PR",
        teammateIds: ["lead", "peer"],
        leadId: "lead",
        taskIds: ["a"],
      },
    },
    teammates: {
      peer: {
        teamId: "team",
        name: "Reader",
        description: "Read",
        config: { systemPrompt: "Inspect" },
      },
    },
    tasks: { a: { assignedTo: "peer", description: "Check tests" } },
  }
  expect(desktopTeam("team", state)).toEqual({
    name: "Review",
    objective: "Review PR",
    members: [{ name: "Reader", task: "Check tests", instructions: "Inspect" }],
  })
  state.teammates.peer.teamId = "other"
  expect(() => desktopTeam("team", state)).toThrow("Invalid Squad binding")
})

it("waits for Host readiness, sequences writes and closes only its own private pipe", async () => {
  const sent: unknown[] = []
  let push!: (frame: unknown) => void
  const onDisconnect = jest.fn()
  const port = desktopPort(
    async (receive) => {
      push = receive
    },
    async (frame) => {
      sent.push(frame)
    }
  )
  const message = jest.fn()
  const off = port.listen(message, onDisconnect)
  port.send({ kind: "listen" })
  await new Promise((resolve) => setTimeout(resolve, 1))
  expect(sent).toEqual([])
  push({ kind: "hello" })
  port.send({ kind: "listen" })
  port.send({ kind: "select", id: "one" })
  await new Promise((resolve) => setTimeout(resolve, 1))
  expect(sent).toEqual([{ kind: "listen" }, { kind: "select", id: "one" }])
  push({ kind: "closed" })
  expect(onDisconnect).toHaveBeenCalledTimes(1)
  off()
  push({ kind: "transcript" })
  expect(message).toHaveBeenCalledTimes(1)
})
it("closes the renderer if startup fails", async () => {
  const onDisconnect = jest.fn()
  const port = desktopPort(async () => {
    throw new Error("offline")
  }, jest.fn())
  port.listen(jest.fn(), onDisconnect)
  await new Promise((resolve) => setTimeout(resolve, 1))
  expect(onDisconnect).toHaveBeenCalledTimes(1)
})
