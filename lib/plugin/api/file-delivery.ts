/**
 * `ctx.files.deliver`: a file that a program made becomes an attachment of a
 * conversation, next to the user's uploads. The Host reads it slice by slice,
 * so neither its size nor its content passes through the plugin.
 */

import type {
  PluginDeliveredFile,
  PluginFileDeliverOptions,
} from "@cognia/plugin-contract/types/plugin/index"
import { decodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import { nanoid } from "nanoid"

import { joinPath, pathWithin } from "@/lib/agents/instructions/paths"
import type { WorkspaceFileChunk } from "@/lib/files/workspace-fs"
import { loadPort } from "@/lib/modules/ports"
import { invokePluginApi } from "@/lib/plugin/core/transport"
import { sleep } from "@/lib/sync/scheduling"
import {
  captureStartOrigin,
  conversationOfStart,
  resolveStartPlace,
  type StartOrigin,
} from "@/lib/plugin/persistent-processes/place"

import { requireApiPermissionWithConsent } from "./api-permission-gate"

/** The largest slice that both readers return. */
const CHUNK_BYTES = 4 * 1024 * 1024
/**
 * How long a file must stay as it is after its end was read. A small one is
 * read in one go, so nothing else would tell that a program still writes to it.
 */
const SETTLE_MS = 500

const idPrefix = (pluginId: string) => `plugin-file:${pluginId}:`

type ReadChunk = (offset: number) => Promise<Omit<WorkspaceFileChunk, "mtimeMs">>

async function openSource(
  pluginId: string,
  { path, from = "data" }: PluginFileDeliverOptions,
  origin: StartOrigin
): Promise<ReadChunk> {
  if (from === "data") {
    return (offset) =>
      invokePluginApi(pluginId, "fs:readChunk", { path, offset, length: CHUNK_BYTES })
  }
  const [{ isSensitivePath }, { readWorkspaceFileChunk, statWorkspaceFile }] = await Promise.all([
    import("@/lib/files/sensitive-paths"),
    import("@/lib/files/workspace-fs"),
  ])
  if (path.split(/[\\/]+/).includes("..")) throw new Error(`"${path}" leaves its folder`)
  const { root, workspace } = await resolveStartPlace(pluginId, origin)
  const file = joinPath(root, path)
  // The plugin may have named a folder that is protected as a whole.
  if (isSensitivePath(file)) throw new Error(`"${path}" may hold credentials`)
  // Read from the workspace around it, and with the Host's own check: a folder
  // on the way may be a link to a protected one, or out of the workspace.
  const inWorkspace = pathWithin(workspace, file)
  const stat = await statWorkspaceFile(workspace, inWorkspace)
  if (!stat.exists) throw new Error(`"${path}" does not exist`)
  if (stat.isSymlink || stat.isDir) throw new Error(`"${path}" is not a regular file`)
  return (offset) => readWorkspaceFileChunk(workspace, inWorkspace, offset, CHUNK_BYTES, false)
}

async function readWhole(
  read: ReadChunk,
  path: string,
  maxBytes: number,
  signal: AbortSignal | undefined
): Promise<Blob[]> {
  // A Blob each, so that a large file does not fill the memory of the page.
  const parts: Blob[] = []
  let offset = 0
  let first: Awaited<ReturnType<ReadChunk>> | undefined
  const busy = () => new Error(`"${path}" is still being written`)
  const changed = (chunk: Awaited<ReturnType<ReadChunk>>) =>
    chunk.size !== first?.size || chunk.version !== first.version
  while (true) {
    signal?.throwIfAborted()
    const chunk = await read(offset)
    first ??= chunk
    if (chunk.size === 0) throw new Error(`"${path}" is empty`)
    if (chunk.size > maxBytes) throw new Error(`"${path}" is larger than ${maxBytes} bytes`)
    const cut = chunk.bytesRead === 0 && !chunk.eof
    if (cut || changed(chunk)) throw busy()
    parts.push(new Blob([decodeBase64(chunk.dataBase64) as Uint8Array<ArrayBuffer>]))
    offset += chunk.bytesRead
    if (!chunk.eof) continue
    await sleep(SETTLE_MS, signal)
    signal?.throwIfAborted()
    if (changed(await read(offset))) throw busy()
    return parts
  }
}

export async function deliverPluginFile(
  pluginId: string,
  options: PluginFileDeliverOptions,
  mimeTypeOf: (name: string) => string
): Promise<PluginDeliveredFile> {
  const { path, from, signal } = options
  // Taken before the first await: another call may be the running one after it.
  const origin = captureStartOrigin(pluginId, {
    invocationId: options.invocationId,
    ...(typeof from === "object" ? { workspace: from } : {}),
  })
  const chatSessionId = options.chatSessionId ?? conversationOfStart(origin)
  if (!chatSessionId) throw new Error("name the conversation that gets the file")
  const name = options.name ?? path.split(/[\\/]/).pop() ?? ""
  if (!name.trim() || /[\\/]/.test(name)) throw new Error("name must be a filename without a path")
  const mimeType = options.mimeType ?? mimeTypeOf(name)
  if (!mimeType.includes("/")) throw new Error("mimeType is invalid")
  await requireApiPermissionWithConsent(pluginId, "filesystem:read", "files.deliver")
  await requireApiPermissionWithConsent(pluginId, "session:write", "files.deliver")
  signal?.throwIfAborted()

  const [{ getSession }, { putSessionAsset, SESSION_ASSET_MAX_BYTES }] = await Promise.all([
    import("@/lib/db/sessions"),
    import("@/lib/db/session-assets"),
  ])
  if (!(await getSession(chatSessionId))) throw new Error("the conversation does not exist")
  const read = await openSource(pluginId, options, origin)
  const parts = await readWhole(read, path, SESSION_ASSET_MAX_BYTES, signal)
  signal?.throwIfAborted()
  const asset = await putSessionAsset({
    sessionId: chatSessionId,
    assetId: `${idPrefix(pluginId)}${nanoid()}`,
    blob: new Blob(parts, { type: mimeType }),
    filename: name,
    mediaType: mimeType,
  })
  return {
    id: asset.assetId,
    chatSessionId,
    name: asset.filename,
    mimeType: asset.mediaType,
    size: asset.byteSize,
    sha256: asset.contentHash,
  }
}

export async function showDeliveredFile(
  pluginId: string,
  { id, chatSessionId }: Pick<PluginDeliveredFile, "id" | "chatSessionId">
): Promise<boolean> {
  if (!id.startsWith(idPrefix(pluginId))) return false
  const links = await loadPort("conversation-file-links")
  return (await links?.showUpload({ sessionId: chatSessionId, assetId: id })) ?? false
}
