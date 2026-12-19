#!/usr/bin/env node

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

import { ACP_V1_CONTRACT, validateAcpV1Coverage } from "./lib/acp-v1-contract.mjs"
import { COMPANION_SOURCES } from "./lib/companion-source-paths.mjs"

const stableMetaPath = new URL("../../protocol/acp/v1/meta.json", import.meta.url)
const previewMetaPath = new URL("../../protocol/acp/v1/meta.unstable.json", import.meta.url)
const acpClientSource = readFileSync(
  new URL("../../packages/agent-acp/src/client.ts", import.meta.url),
  "utf8"
)
const jsonRpcPeerSource = readFileSync(
  new URL("../../packages/agent-runtime-kit/src/json-rpc-peer.ts", import.meta.url),
  "utf8"
)
const serverHandlerSource = readFileSync(
  new URL(`../../${COMPANION_SOURCES.acpHandler}`, import.meta.url),
  "utf8"
)
const packageManifest = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8")
)
const stableMetaBytes = readFileSync(stableMetaPath)
const previewMetaBytes = readFileSync(previewMetaPath)
const stableMetaSha256 = createHash("sha256").update(stableMetaBytes).digest("hex")
const previewMetaSha256 = createHash("sha256").update(previewMetaBytes).digest("hex")

if (packageManifest.dependencies?.[ACP_V1_CONTRACT.sdk.package] !== ACP_V1_CONTRACT.sdk.version) {
  throw new Error(
    `ACP SDK version drift: expected ${ACP_V1_CONTRACT.sdk.version}, received ${packageManifest.dependencies?.[ACP_V1_CONTRACT.sdk.package] ?? "missing"}`
  )
}

if (stableMetaSha256 !== ACP_V1_CONTRACT.schema.stable.metaSha256) {
  throw new Error(
    `ACP v1 stable meta checksum drift: expected ${ACP_V1_CONTRACT.schema.stable.metaSha256}, received ${stableMetaSha256}`
  )
}

if (previewMetaSha256 !== ACP_V1_CONTRACT.schema.preview.metaSha256) {
  throw new Error(
    `ACP v1 preview meta checksum drift: expected ${ACP_V1_CONTRACT.schema.preview.metaSha256}, received ${previewMetaSha256}`
  )
}

function implemented(expected, ...sources) {
  return expected.filter((value) => sources.some((source) => source.includes(`"${value}"`)))
}

const clientCoverage = {
  clientToAgent: implemented(ACP_V1_CONTRACT.stable.clientToAgent, acpClientSource),
  agentToClient: implemented(ACP_V1_CONTRACT.stable.agentToClient, acpClientSource),
  protocol: implemented(ACP_V1_CONTRACT.stable.protocol, jsonRpcPeerSource),
  updates: implemented(ACP_V1_CONTRACT.stable.updates, acpClientSource),
}
const clientResult = validateAcpV1Coverage(clientCoverage)

if (!clientResult.complete) {
  throw new Error(`ACP v1 client contract drift: ${JSON.stringify(clientResult.missing)}`)
}

// Independently verify the Rust ACP server implements every stable clientToAgent
// method and protocol method (so client presence never masks a missing server handler).
const serverMissingClientToAgent = ACP_V1_CONTRACT.stable.clientToAgent.filter(
  (method) => !serverHandlerSource.includes(`"${method}"`)
)
const serverMissingProtocol = ACP_V1_CONTRACT.stable.protocol.filter(
  (method) => !serverHandlerSource.includes(`"${method}"`)
)
if (serverMissingClientToAgent.length > 0 || serverMissingProtocol.length > 0) {
  throw new Error(
    `ACP v1 server contract drift: ${JSON.stringify({
      clientToAgent: serverMissingClientToAgent,
      protocol: serverMissingProtocol,
    })}`
  )
}

if (ACP_V1_CONTRACT.reserved.v2.advertised) {
  throw new Error("ACP v2 must not be advertised by default while the protocol is Preview")
}

console.log(
  `ACP v1 contract OK (schema ${ACP_V1_CONTRACT.schema.stable.version}, SDK ${ACP_V1_CONTRACT.sdk.version})`
)
