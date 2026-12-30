/** @jest-environment jsdom */
import { renderHook } from "@testing-library/react"

import type { SlashCommand } from "@/lib/slash-commands/builtin"
import { pluginSlashCommandsToSlashCommands } from "@/lib/slash-commands/plugin-commands"
import { parseSegments } from "@/lib/slash-commands/parse-segments"
import type { ChatSession } from "@cognia/agent-config-types"

import { useComposerSlashCommands } from "./use-composer-slash-commands"

let plugin: SlashCommand[] = []
jest.mock("@/hooks/chat/use-plugin-slash-commands", () => ({
  usePluginSlashCommands: () => plugin,
}))

const cmd = (name: string, extra: Partial<SlashCommand> = {}) =>
  ({ name, description: name, ...extra }) as SlashCommand

function render(customCommands: SlashCommand[], session: Partial<ChatSession> | null = null) {
  return renderHook(() =>
    useComposerSlashCommands({
      customCommands,
      props: { session: session as ChatSession | null },
    })
  ).result.current
}

beforeEach(() => {
  plugin = []
})

it("merges built-in, workspace and plugin commands once per name", () => {
  plugin = [cmd("record-skill"), cmd("plugin-only")]
  const { slashCommands } = render([cmd("deploy")])
  const names = slashCommands.map((c) => c.name)

  expect(names).toContain("deploy")
  expect(names).toContain("plugin-only")
  expect(names.filter((n) => n === "record-skill")).toHaveLength(1)
})

it("resolves a typed command by name, scope included, and leaves side chats out of a workbench", () => {
  const { commandMap, commandScope } = render([cmd("deploy", { scope: "workspace" } as never)])
  expect(commandMap.get("deploy")?.name).toBe("deploy")
  expect(commandScope("deploy")).toBe("workspace")
  expect(commandScope("missing")).toBeUndefined()

  expect(commandMap.has("btw")).toBe(true)
  const aside = render([], { kind: "resource-workbench" } as Partial<ChatSession>)
  expect(aside.commandMap.has("btw")).toBe(false)
  expect(aside.slashCommands.some((c) => c.name === "side")).toBe(false)
})

it("recognizes both canonical and friendly commands without duplicate picker rows", () => {
  plugin = pluginSlashCommandsToSlashCommands(
    ["a", "b"].map((pluginId) => ({
      id: pluginId + ".run",
      name: "launch",
      source: "plugin",
      pluginId,
      activationId: "run",
    }))
  )
  const { commandMap, commandScope, slashCommands } = render([])
  expect(commandMap.get("a.run")).toBe(commandMap.get("launch"))
  expect(commandMap.get("b.run")).not.toBe(commandMap.get("launch"))
  expect(commandScope("a.run")).toBe("plugin")
  const names = slashCommands
    .filter((command) => command.scope === "plugin")
    .map((command) => command.name)
  expect(names).toEqual(["launch", "b.run"])
  expect(parseSegments("/a.run a", (name) => commandMap.has(name))).toMatchObject([
    { kind: "command", name: "a.run", args: "a" },
  ])
})

it("keeps a disallowed side-chat command out of the canonical map as well", () => {
  plugin = pluginSlashCommandsToSlashCommands([
    {
      id: "p.btw",
      name: "btw",
      source: "plugin",
      pluginId: "p",
      activationId: "btw",
    },
  ])
  const aside = render([], { kind: "resource-workbench" } as Partial<ChatSession>)
  expect(aside.commandMap.has("p.btw")).toBe(false)
})
