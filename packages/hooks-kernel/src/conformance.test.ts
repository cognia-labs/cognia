/** @jest-environment node */
import { readFileSync } from "node:fs"
import path from "node:path"

import { outcomeFromExit, type CommandExit } from "./command"
import { foldOutcomes } from "./decision"
import { applyFailureContract, hookFailure } from "./failure"
import type { HandlerPolicy, HookOutcome } from "./types"

// `hooks/failure-contract-conformance.json` is read by this suite and by the
// Rust runner's (crates/cognia-hooks/src/command.rs), so a runner that drifts
// fails its own tests.
const TABLE = path.join(__dirname, "..", "..", "..", "hooks", "failure-contract-conformance.json")

type PolicyName = "user" | "managed" | "failClosed"
interface Expected {
  block?: string
  warning?: string
  context?: string
  warnings?: string[]
  permissionDecision?: string
}
interface Table {
  exits: { name: string; exit: CommandExit; policy: PolicyName; expected: Expected }[]
  failures: {
    name: string
    failure: Record<string, unknown> & { kind: string }
    policy: PolicyName
    expected: Expected
  }[]
  merge: {
    name: string
    rails?: string[]
    outcomes: { block?: string; context?: string; warning?: string; permissionDecision?: string }[]
    expected: Expected
  }[]
}

const table = JSON.parse(readFileSync(TABLE, "utf8")) as Table

function policy(name: PolicyName): HandlerPolicy {
  return name === "managed"
    ? { policyClass: "managed", failClosed: false }
    : { policyClass: "user", failClosed: name === "failClosed" }
}

function failureOutcome(f: Table["failures"][number]["failure"]): HookOutcome {
  switch (f.kind) {
    case "timeout":
      return hookFailure.timeout(f.ms as number)
    case "spawn":
      return hookFailure.notStarted(f.detail)
    case "http-status":
      return hookFailure.httpStatus(f.status as number)
    case "network":
      return hookFailure.network(f.detail)
    case "unavailable":
      return hookFailure.unavailable(f.handlerType as string)
    default:
      throw new Error(`conformance table names an unknown failure kind: ${f.kind}`)
  }
}

function summary(outcome: HookOutcome): Expected {
  return {
    ...(outcome.block !== undefined ? { block: outcome.block } : {}),
    ...(outcome.warning !== undefined ? { warning: outcome.warning } : {}),
    ...(outcome.additionalContext !== undefined ? { context: outcome.additionalContext } : {}),
  }
}

describe("failure-contract conformance", () => {
  it("has cases in every section", () => {
    expect(table.exits.length).toBeGreaterThan(0)
    expect(table.failures.length).toBeGreaterThan(0)
    expect(table.merge.length).toBeGreaterThan(0)
  })

  it.each(table.exits.map((c) => [c.name, c] as const))("exit: %s", (_name, c) => {
    expect(summary(applyFailureContract(policy(c.policy), outcomeFromExit(c.exit)))).toEqual(
      c.expected
    )
  })

  it.each(table.failures.map((c) => [c.name, c] as const))("failure: %s", (_name, c) => {
    expect(summary(applyFailureContract(policy(c.policy), failureOutcome(c.failure)))).toEqual(
      c.expected
    )
  })

  it.each(table.merge.map((c) => [c.name, c] as const))("merge: %s", (_name, c) => {
    const dec = foldOutcomes(
      c.outcomes.map((o) => ({
        ...(o.block !== undefined ? { block: o.block } : {}),
        ...(o.warning !== undefined ? { warning: o.warning } : {}),
        ...(o.context !== undefined ? { additionalContext: o.context } : {}),
        ...(o.permissionDecision !== undefined
          ? { permissionDecision: o.permissionDecision as "ask" | "allow" }
          : {}),
      }))
    )
    expect({
      ...summary(dec),
      warnings: dec.warnings,
      ...(dec.permissionDecision !== undefined
        ? { permissionDecision: dec.permissionDecision }
        : {}),
    }).toEqual(c.expected)
  })
})
