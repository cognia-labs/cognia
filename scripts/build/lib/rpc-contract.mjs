import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { importTsModule } from "./import-ts-module.mjs"

const PROTOCOL = "packages/agent/src/rpc/protocol.ts"

/**
 * The one rule that is code and not a schema. A schema cannot say what it
 * accepts, so its source stands in for it.
 */
const HANDOFF_RULE = "packages/agent/src/handoff-envelope.ts"

/** Schema fields that say nothing about what a peer may send. */
const FOR_READERS = new Set(["expects", "message", "reference"])

const byText = (left, right) => (left < right ? -1 : left > right ? 1 : 0)

/**
 * What a Valibot schema accepts, as plain data. A field this function does not
 * know counts until it is named above.
 *
 * @param {unknown} value a schema, one of its actions, or a value inside one
 * @returns {unknown}
 */
export function describeSchema(value) {
  if (typeof value === "function") return { rule: String(value).replace(/\s+/g, " ") }
  if (value instanceof RegExp || typeof value === "bigint") return String(value)
  if (value === undefined) return null
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(describeSchema)
  // `v.pipe` copies its first schema's fields next to `pipe`, which lists it again.
  if (Array.isArray(value.pipe)) return { pipe: value.pipe.map(describeSchema) }
  const described = Object.fromEntries(
    Object.keys(value)
      .filter((key) => !key.startsWith("~") && !FOR_READERS.has(key))
      .sort(byText)
      .map((key) => [key, describeSchema(value[key])])
  )
  // The order of a picklist changes nothing; the order of a union does.
  if (value.type === "picklist") described.options = [...value.options].sort()
  return described
}

/** Code without comments, blank lines and indentation. */
export function sourceWithoutComments(source) {
  return source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^(\/\/|\/\*|\*)/.test(line))
    .join("\n")
}

/** What a client and a Host must agree on, from the protocol module's exports. */
export function describeRpcContract(protocol, handoffSource) {
  const calls = (schemas) =>
    Object.fromEntries(
      Object.keys(schemas)
        .sort(byText)
        .map((method) => [
          method,
          {
            params: describeSchema(schemas[method].params),
            result: describeSchema(schemas[method].result),
          },
        ])
    )
  return {
    protocolVersion: protocol.RPC_PROTOCOL_VERSION,
    errorCodes: describeSchema(protocol.RPC_ERROR_CODES),
    methods: calls(protocol.rpcMethodSchemas),
    sideEffectingMethods: [...protocol.SIDE_EFFECTING_METHODS].sort(),
    hostRequests: calls(protocol.hostRequestSchemas),
    hostNotifications: [...protocol.HOST_NOTIFICATION_METHODS].sort(),
    workerDrainingCode: protocol.WORKER_DRAINING_CODE,
    handoffRule: sourceWithoutComments(handoffSource),
  }
}

/**
 * SHA-256 of the RPC contract in this checkout. A Host package records it when
 * it is built. An SDK release compares it with the Host it names, because the
 * two are released apart (ADR-0284).
 *
 * @param {string} root repository root
 * @returns {Promise<string>}
 */
export async function rpcContractDigest(root) {
  const contract = describeRpcContract(
    await importTsModule(path.join(root, PROTOCOL)),
    fs.readFileSync(path.join(root, HANDOFF_RULE), "utf8")
  )
  return createHash("sha256").update(JSON.stringify(contract)).digest("hex")
}
