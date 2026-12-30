import { commandNames, manifestSlashCommands, projectPluginSlashTokens } from "./manifest"

it("derives the same owner, alias and display tokens for activation and registration", () => {
  const commands = manifestSlashCommands("org.p", {
    id: "task.run",
    name: " /go ",
    aliases: [" /Launch ", "launch", "TASK.RUN", ""],
    descriptionKey: "commands.run",
  })
  expect(commands.map((command) => command.pluginId)).toEqual(["org.p", "org.p"])
  expect(commandNames("task.run", commands)).toEqual([
    "task.run",
    "org.p.task.run",
    "go",
    "org.p.task.run#alias:launch",
    "launch",
  ])
})

it("reserves native and canonical command ids when projecting friendly names", () => {
  const commands = [
    ...manifestSlashCommands("a", { id: "run", name: "/model" }),
    ...manifestSlashCommands("b", { id: "run", name: "/go" }),
    ...manifestSlashCommands("c", { id: "run", name: "/go" }),
    ...manifestSlashCommands("d", { id: "run", name: "/b.run" }),
  ]
  expect(projectPluginSlashTokens(commands, ["model"]).map(({ name }) => name)).toEqual([
    "a.run",
    "go",
    "c.run",
    "d.run",
  ])
})
