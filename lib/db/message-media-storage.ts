import Dexie, { type DBCore } from "dexie"
import { readBlobAsArrayBuffer } from "@cognia/ocr/blob-utils"

const variants = ["blob", "originalBlob", "thumbBlob"] as const
type StoredBlob = {
  mediaBytes: ArrayBuffer
  type: string
  name?: string
  lastModified?: number
}
type Media = Partial<Record<(typeof variants)[number], Blob | StoredBlob>>

async function bufferMedia(row: Media): Promise<Media> {
  const stored = { ...row }
  for (const key of variants) {
    const blob = row[key]
    if (!(blob instanceof Blob)) continue
    stored[key] = {
      mediaBytes: await readBlobAsArrayBuffer(blob),
      type: blob.type,
      ...(typeof File !== "undefined" && blob instanceof File
        ? { name: blob.name, lastModified: blob.lastModified }
        : {}),
    }
  }
  return stored
}

function readMedia(row: Media): Media {
  let result = row
  for (const key of variants) {
    const stored = row?.[key]
    if (!stored || !("mediaBytes" in stored)) continue
    if (result === row) result = { ...row }
    result[key] =
      stored.name !== undefined && typeof File !== "undefined"
        ? new File([stored.mediaBytes], stored.name, {
            type: stored.type,
            lastModified: stored.lastModified,
          })
        : new Blob([stored.mediaBytes], { type: stored.type })
  }
  return result
}

export function installMessageMediaStorage(db: Dexie): void {
  db.table<Media>("messageMedia").hook("reading", readMedia)
  db.use({
    stack: "dbcore",
    name: "MessageMediaStorage",
    level: -1,
    create(down: DBCore) {
      let bufferBlobs = false
      return {
        ...down,
        table(name) {
          const table = down.table(name)
          if (name !== "messageMedia") return table
          return {
            ...table,
            mutate(request) {
              if (request.type !== "add" && request.type !== "put") return table.mutate(request)
              const saveBuffers = () =>
                Dexie.waitFor(Promise.all(request.values.map(bufferMedia))).then((values) =>
                  table.mutate({ ...request, values })
                )
              if (bufferBlobs) return saveBuffers()
              return table.mutate(request).then((result) => {
                if (
                  result.numFailures === 0 ||
                  result.numFailures !== request.values.length ||
                  !Object.values(result.failures).every(
                    (error) =>
                      error.name === "UnknownError" &&
                      error.message.includes(
                        "Error preparing Blob/File data to be stored in object store"
                      )
                  )
                )
                  return result
                bufferBlobs = true
                return saveBuffers()
              })
            },
          }
        },
      }
    },
  })
}
