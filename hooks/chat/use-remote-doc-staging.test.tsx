import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  registerDocsProvider,
  getDocsProvider as lookupDocsProvider,
} from "@/lib/docs-providers/registry"
import { act, renderHook, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import messages from "@/i18n/messages/en.json"

jest.mock("sonner", () => ({
  toast: {
    loading: jest.fn(() => "toast-1"),
    success: jest.fn(),
    error: jest.fn(),
    warning: jest.fn(),
    dismiss: jest.fn(),
  },
}))
jest.mock("@/lib/docs-providers", () => ({
  ...jest.requireActual("@/lib/docs-providers/types"),
  getDocsProvider: jest.fn(),
}))

import { toast } from "sonner"
import { DocsProviderError, getDocsProvider } from "@/lib/docs-providers"
import type { RemoteDocContent, RemoteDocRef } from "@/lib/docs-providers"
import {
  remoteDocFileName,
  remoteDocToFile,
  useRemoteDocStaging,
  type UseRemoteDocStagingOptions,
} from "./use-remote-doc-staging"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
afterAll(fixture.dispose)

const getProviderMock = getDocsProvider as jest.Mock

const REF: RemoteDocRef = {
  providerId: "lark",
  kind: "doc",
  id: "doxcn1",
  title: "Q3 Plan",
}

function content(overrides: Partial<RemoteDocContent> = {}): RemoteDocContent {
  return { ref: REF, title: "Q3 Plan", text: "body text", format: "markdown", ...overrides }
}

function wrapper({ children }: { children: ReactNode }) {
  return (
    <NextIntlClientProvider locale="en" messages={messages}>
      {children}
    </NextIntlClientProvider>
  )
}

/** jsdom's `File` has no `.text()`, so read it the way the browser API allows. */
function readFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsText(file)
  })
}

/** Stages everything it is handed, like a gate with room to spare. */
function stagingEverything() {
  return jest.fn(async (files: File[]) => files)
}

function renderStaging(acceptFiles: jest.Mock = stagingEverything()) {
  const { result } = renderHook(() => useRemoteDocStaging({ acceptFiles }), { wrapper })
  return { stage: result.current, acceptFiles }
}

beforeEach(async () => {
  jest.clearAllMocks()
  await fixture.restore()
})
async function seedConnection() {
  await getDb().authConnections.put({
    id: "a",
    status: "connected",
    revision: 1,
    identityKey: "staging-identity",
  } as never)
}

describe("remoteDocFileName", () => {
  it("keeps the title, dropping only characters a filesystem would reject", () => {
    expect(remoteDocFileName("Q3 Plan: v2/final", "id", "markdown")).toBe("Q3 Plan v2 final.md")
  })

  it("preserves CJK titles", () => {
    expect(remoteDocFileName("三季度计划", "id", "csv")).toBe("三季度计划.csv")
  })

  it("falls back to the document id when nothing usable survives", () => {
    expect(remoteDocFileName("///", "doxcn1", "text")).toBe("doxcn1.txt")
    expect(remoteDocFileName("   ", "doxcn1", "text")).toBe("doxcn1.txt")
  })

  it("bounds the length so the attachment chip stays readable", () => {
    expect(remoteDocFileName("a".repeat(500), "id", "markdown")).toHaveLength(120 + 3)
  })
})

describe("remoteDocToFile", () => {
  it("marks a semantically partial body even when the provider forgot the legacy flag", async () => {
    const body = await readFile(
      remoteDocToFile(
        content({
          completeness: { status: "partial", reasons: ["inaccessible-block", "parse-degraded"] },
        })
      )
    )
    expect(body).toContain("inaccessible-block")
    expect(body).toContain("parse-degraded")
    expect(body).toContain("Incomplete")
  })
  it("frames the body as untrusted external content", async () => {
    const body = await readFile(remoteDocToFile(content()))
    expect(body).toContain("Untrusted")
    expect(body).toContain("body text")
  })

  it.each([
    ["markdown", "text/markdown", ".md"],
    ["text", "text/plain", ".txt"],
    ["csv", "text/csv", ".csv"],
  ] as const)("routes %s to %s", (format, mime, ext) => {
    const file = remoteDocToFile(content({ format }))
    expect(file.type).toBe(mime)
    expect(file.name.endsWith(ext)).toBe(true)
  })
})

describe("useRemoteDocStaging", () => {
  it.each(["refused", "failed"])(
    "removes the local capture binding when intake is %s",
    async (outcome) => {
      await seedConnection()
      const doc = {
        ...REF,
        providerId: "plugin:staging/docs",
        accountBinding: { accountId: "a", authorizationEpoch: "1" },
      }
      const listAccounts = jest.fn(async () => [
        { id: "a", label: "Alice", authorizationEpoch: "1" },
      ])
      getProviderMock.mockReturnValue({
        listAccounts,
        fetch: async () => content({ ref: doc }),
      })
      const intake = jest.fn(
        async (
          files: File[],
          options: Parameters<UseRemoteDocStagingOptions["acceptFiles"]>[1]
        ) => {
          const provenance = options.provenance.get(files[0])!
          expect(await getDb().remoteDocumentConnections.get(provenance.captureId!)).toMatchObject({
            connectionRef: "a",
          })
          if (outcome === "failed") throw new Error("quota")
          return []
        }
      )
      const { stage } = renderStaging(intake)
      await expect(
        stage({ providerId: doc.providerId, connectorAccountId: "a", doc })
      ).resolves.toBeNull()
      expect(intake).toHaveBeenCalledTimes(1)
      expect(listAccounts).toHaveBeenCalledWith({
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      })
      expect(await getDb().remoteDocumentConnections.count()).toBe(0)
    }
  )
  it.each(["setup", "cleanup"])(
    "stages through the registry even when a plugin account subscription fails during %s",
    async (failure) => {
      await seedConnection()
      const stop = jest.fn(() => {
        throw new Error("Broken disposer")
      })
      const dispose = registerDocsProvider({
        id: "plugin:staging/docs",
        mentionPrefix: "staging.docs:",
        kinds: ["doc"],
        hosts: ["web"],
        listAccounts: async () => [{ id: "a", label: "Alice", authorizationEpoch: "1" }],
        subscribeAccounts: () => {
          if (failure === "setup") throw new Error("Broken subscription")
          return stop
        },
        matchRef: () => null,
        fetch: async (ref) => content({ ref }),
      })
      getProviderMock.mockImplementation(lookupDocsProvider)
      const { stage, acceptFiles } = renderStaging()
      try {
        const staged = await stage({
          providerId: "plugin:staging/docs",
          connectorAccountId: "a",
          doc: {
            ...REF,
            providerId: "plugin:staging/docs",
            accountBinding: { accountId: "a", authorizationEpoch: "1" },
          },
        })
        expect(staged).toBeInstanceOf(File)
        expect(acceptFiles).toHaveBeenCalledTimes(1)
        const provenance = acceptFiles.mock.calls[0][1].provenance.get(staged)
        expect(provenance).toMatchObject({ connectionScoped: true, captureId: expect.any(String) })
        expect(await getDb().remoteDocumentConnections.get(provenance.captureId)).toMatchObject({
          connectionRef: "a",
          identityKey: "staging-identity",
        })
        if (failure === "cleanup") expect(stop).toHaveBeenCalledTimes(1)
      } finally {
        dispose()
      }
    }
  )

  it("surfaces semantic partial content and rejects empty partial bodies", async () => {
    getProviderMock.mockReturnValue({
      fetch: async () =>
        content({ completeness: { status: "partial", reasons: ["parse-degraded"] } }),
    })
    const { stage, acceptFiles } = renderStaging()
    await stage({ providerId: "lark", connectorAccountId: "cai_1", doc: REF })
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("could not be read"))
    expect(await readFile(acceptFiles.mock.calls[0][0][0])).toContain("parse-degraded")
    acceptFiles.mockClear()
    jest.mocked(toast.success).mockClear()
    getProviderMock.mockReturnValue({
      fetch: async () => content({ text: " \n", completeness: { status: "partial", reasons: [] } }),
    })
    expect(await stage({ providerId: "lark", connectorAccountId: "cai_1", doc: REF })).toBeNull()
    expect(acceptFiles).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith(expect.any(String), { id: "toast-1" })
  })

  it("does not cancel a valid epoch when a superseded account verification fails", async () => {
    let changed: () => void = () => undefined
    let rejectOld!: (error: Error) => void
    const listAccounts = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectOld = reject
          })
      )
      .mockResolvedValue([{ id: "a", label: "A", authorizationEpoch: "same" }])
    const fetchDoc = jest.fn(async (_ref: RemoteDocRef, _opts: { signal: AbortSignal }) =>
      content()
    )
    getProviderMock.mockReturnValue({
      listAccounts,
      fetch: fetchDoc,
      subscribeAccounts: (listener: () => void) => {
        changed = listener
        return jest.fn()
      },
    })
    const { stage } = renderStaging()
    const pending = stage({
      providerId: "lark",
      connectorAccountId: "a",
      doc: { ...REF, accountBinding: { accountId: "a", authorizationEpoch: "same" } },
    })
    await act(async () => {
      changed()
      await Promise.resolve()
      rejectOld(new Error("old snapshot unavailable"))
    })
    expect(await pending).toBeInstanceOf(File)
    expect(fetchDoc.mock.calls[0]?.[1].signal.aborted).toBe(false)
  })
  it("rejects a pick bound to a different account before any fetch", async () => {
    const fetchDoc = jest.fn(async () => content())
    getProviderMock.mockReturnValue({ fetch: fetchDoc })
    const { stage, acceptFiles } = renderStaging()
    expect(
      await stage({
        providerId: "lark",
        connectorAccountId: "b",
        doc: { ...REF, accountBinding: { accountId: "a" } },
      })
    ).toBeNull()
    expect(fetchDoc).not.toHaveBeenCalled()
    expect(acceptFiles).not.toHaveBeenCalled()
  })

  it("discards a fetched body after the bound account disconnects", async () => {
    let changed: () => void = () => undefined
    let finish!: (value: RemoteDocContent) => void
    const fetchDoc = jest.fn(
      () =>
        new Promise<RemoteDocContent>((resolve) => {
          finish = resolve
        })
    )
    let connected = true
    getProviderMock.mockReturnValue({
      listAccounts: async () =>
        connected ? [{ id: "a", label: "A", authorizationEpoch: "epoch" }] : [],
      subscribeAccounts: (listener: () => void) => {
        changed = listener
        return jest.fn()
      },
      fetch: fetchDoc,
    })
    const { stage, acceptFiles } = renderStaging()
    const pending = stage({
      providerId: "lark",
      connectorAccountId: "a",
      doc: { ...REF, accountBinding: { accountId: "a", authorizationEpoch: "epoch" } },
    })
    await act(async () => {
      await Promise.resolve()
    })
    connected = false
    changed()
    finish(content())
    expect(await pending).toBeNull()
    expect(acceptFiles).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("discards a late fetch after the staging hook unmounts", async () => {
    let finish!: (value: RemoteDocContent) => void
    getProviderMock.mockReturnValue({
      fetch: () =>
        new Promise<RemoteDocContent>((resolve) => {
          finish = resolve
        }),
    })
    const acceptFiles = stagingEverything()
    const { result, unmount } = renderHook(() => useRemoteDocStaging({ acceptFiles }), { wrapper })
    const pending = result.current({ providerId: "lark", connectorAccountId: "cai_1", doc: REF })
    unmount()
    finish(content())
    expect(await pending).toBeNull()
    expect(acceptFiles).not.toHaveBeenCalled()
  })

  it("fetches through the provider and stages the result as an attachment", async () => {
    const fetchDoc = jest.fn(async () => content())
    getProviderMock.mockReturnValue({ fetch: fetchDoc })
    const { stage, acceptFiles } = renderStaging()

    const result = await stage({ providerId: "lark", connectorAccountId: "cai_1", doc: REF })

    expect(fetchDoc).toHaveBeenCalledWith(REF, {
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      accountId: "cai_1",
      signal: expect.any(AbortSignal),
    })
    expect(acceptFiles).toHaveBeenCalledTimes(1)
    const [staged] = acceptFiles.mock.calls[0][0] as File[]
    expect(staged.name).toBe("Q3 Plan.md")
    expect(result).toBe(staged)
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("Q3 Plan"), {
      id: "toast-1",
    })
  })

  // The citation travels WITH the file into the gate, which binds it to the
  // attachment it stages. It is never recorded on its own.
  it("hands the gate the document's citation, keyed by the staged file", async () => {
    getProviderMock.mockReturnValue({
      fetch: async () => content({ title: "Q3 Plan (final)" }),
    })
    const { stage, acceptFiles } = renderStaging()

    await stage({ providerId: "lark", connectorAccountId: "cai_1", doc: REF })

    const [[files, options]] = acceptFiles.mock.calls as [
      [File[], { citations: ReadonlyMap<File, unknown> }],
    ]
    expect(options.citations.size).toBe(1)
    expect(options.citations.get(files[0]!)).toEqual({
      kind: "doc",
      id: "lark:doxcn1",
      label: "Q3 Plan (final)",
      raw: "@lark:doxcn1",
    })
  })

  it("warns separately when the provider had to truncate", async () => {
    getProviderMock.mockReturnValue({ fetch: async () => content({ truncated: true }) })
    const { stage } = renderStaging()
    await stage({ providerId: "lark", connectorAccountId: "cai_1", doc: REF })
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("truncated"))
  })

  it("does not warn when nothing was truncated", async () => {
    getProviderMock.mockReturnValue({ fetch: async () => content() })
    const { stage } = renderStaging()
    await stage({ providerId: "lark", connectorAccountId: "cai_1", doc: REF })
    expect(toast.warning).not.toHaveBeenCalled()
  })

  // The gate toasts its own reason (no headroom, too large). Saying "Attached"
  // over it, or reporting the file as staged, would be the same lie the
  // citation used to tell.
  it("reports nothing staged, and claims no attachment, when the gate refuses the file", async () => {
    getProviderMock.mockReturnValue({ fetch: async () => content({ truncated: true }) })
    const { stage } = renderStaging(jest.fn(async () => []))

    const result = await stage({ providerId: "lark", connectorAccountId: "cai_1", doc: REF })

    expect(result).toBeNull()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.warning).not.toHaveBeenCalled()
    expect(toast.dismiss).toHaveBeenCalledWith("toast-1")
  })

  it("says the attach failed, not the fetch, when staging throws", async () => {
    getProviderMock.mockReturnValue({ fetch: async () => content() })
    const { stage } = renderStaging(
      jest.fn(async () => {
        throw new Error("quota")
      })
    )

    const result = await stage({ providerId: "lark", connectorAccountId: "cai_1", doc: REF })

    expect(result).toBeNull()
    expect(toast.success).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith("Could not attach “Q3 Plan”.", { id: "toast-1" })
  })

  it("shows the localized reason for a typed provider failure and stages nothing", async () => {
    getProviderMock.mockReturnValue({
      fetch: async () => {
        throw new DocsProviderError("noPermission")
      },
    })
    const { stage, acceptFiles } = renderStaging()
    const result = await stage({ providerId: "lark", connectorAccountId: "cai_1", doc: REF })
    expect(result).toBeNull()
    expect(acceptFiles).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith("You do not have access to this document.", {
      id: "toast-1",
    })
  })

  it("falls back to the network message for an untyped failure", async () => {
    getProviderMock.mockReturnValue({
      fetch: async () => {
        throw new Error("socket hang up")
      },
    })
    const { stage } = renderStaging()
    await expect(
      stage({ providerId: "lark", connectorAccountId: "cai_1", doc: REF })
    ).resolves.toBeNull()
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Could not reach"), {
      id: "toast-1",
    })
  })

  it("reports an unregistered provider instead of throwing", async () => {
    getProviderMock.mockReturnValue(undefined)
    const { stage, acceptFiles } = renderStaging()
    await expect(
      stage({ providerId: "ghost", connectorAccountId: "x", doc: REF })
    ).resolves.toBeNull()
    expect(acceptFiles).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalled()
  })
})

it("hands the fetched provenance to intake beside the same File's citation", async () => {
  getProviderMock.mockReturnValue({
    fetch: jest.fn(async () => content()),
    listAccounts: jest.fn(async () => []),
  })
  const { stage, acceptFiles } = renderStaging()
  let file: File | null = null
  await act(async () => {
    file = await stage({ providerId: "lark", connectorAccountId: "a", doc: REF })
  })
  const options = acceptFiles.mock.calls[0][1]
  expect(options.provenance.get(file)).toMatchObject({
    providerId: "lark",
    resourceId: REF.id,
    title: "Q3 Plan",
    completeness: { status: "complete" },
  })
  expect(options.citations.has(file)).toBe(true)
  expect(await getDb().remoteDocumentConnections.count()).toBe(0)
  expect(JSON.stringify(options.provenance.get(file))).not.toMatch(
    /accountId|authorizationEpoch|accountBinding/
  )
})

it.each(["dispose", "replace"])(
  "aborts staging on provider %s and never accepts a late body",
  async (change) => {
    let finish!: (value: RemoteDocContent) => void
    let signal!: AbortSignal
    const doc = { ...REF, providerId: "plugin:staging/docs" }
    const source = {
      id: doc.providerId,
      mentionPrefix: "staging.docs:",
      kinds: ["doc" as const],
      hosts: ["tauri" as const],
      listAccounts: async () => [],
      matchRef: () => null,
      fetch: jest.fn(async (_ref, options) => {
        signal = options.signal
        return new Promise<RemoteDocContent>((resolve) => {
          finish = resolve
        })
      }),
    }
    getProviderMock.mockImplementation(lookupDocsProvider)
    let dispose = registerDocsProvider(source)
    const { stage, acceptFiles } = renderStaging()
    let pending!: Promise<File | null>
    act(() => {
      pending = stage({ providerId: doc.providerId, connectorAccountId: "account", doc })
    })
    await waitFor(() => expect(signal).toBeDefined())
    act(() => {
      dispose()
      if (change === "replace") dispose = registerDocsProvider(source)
    })
    expect(signal.aborted).toBe(true)
    await act(async () => {
      expect(await pending).toBeNull()
      finish(content({ ref: doc }))
    })
    expect(acceptFiles).not.toHaveBeenCalled()
    dispose()
  }
)
