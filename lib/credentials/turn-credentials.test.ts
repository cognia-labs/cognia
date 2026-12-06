/** @jest-environment jsdom */
import fs from "node:fs/promises"
import path from "node:path"

import {
  KEYRING_CREDENTIAL_PREFIX,
  __setTurnCredentialBackend,
  freshCredentialKeyId,
  isKeyringSentinel,
  keyIdOfSentinel,
  loadTurnCredential,
  resolveTurnServerCredentials,
  saveTurnCredential,
  sealSyncedTurnServers,
  deleteTurnCredential,
} from "./turn-credentials"

class TestStore {
  readonly map = new Map<string, { username: string; credential: string }>()
  async save(keyId: string, value: { username: string; credential: string }): Promise<void> {
    this.map.set(keyId, { ...value })
  }
  async load(keyId: string): Promise<{ username: string; credential: string } | null> {
    return this.map.get(keyId) ? { ...this.map.get(keyId)! } : null
  }
  async delete(keyId: string): Promise<void> {
    this.map.delete(keyId)
  }
}

let store: TestStore
beforeEach(() => {
  store = new TestStore()
  __setTurnCredentialBackend(store)
})
afterAll(() => {
  __setTurnCredentialBackend(null)
})

describe("freshCredentialKeyId", () => {
  it("returns distinct ids across calls", () => {
    const a = freshCredentialKeyId()
    const b = freshCredentialKeyId()
    expect(a).not.toBe(b)
    expect(a.length).toBeGreaterThan(8)
  })
})

describe("isKeyringSentinel + keyIdOfSentinel", () => {
  it("recognises sentinel strings", () => {
    expect(isKeyringSentinel("kr:abc-123")).toBe(true)
    expect(isKeyringSentinel("plain-credential")).toBe(false)
    expect(isKeyringSentinel(undefined)).toBe(false)
    expect(isKeyringSentinel(null)).toBe(false)
    expect(isKeyringSentinel("")).toBe(false)
  })
  it("extracts the key id", () => {
    expect(keyIdOfSentinel("kr:abc-123")).toBe("abc-123")
    expect(keyIdOfSentinel("plain")).toBe(null)
  })
  it("supports an empty-id sentinel as a separator boundary", () => {
    // Defensive: an empty id behind the prefix shouldn't crash. The
    // resolver will treat it as a missing entry.
    expect(isKeyringSentinel(KEYRING_CREDENTIAL_PREFIX)).toBe(true)
    expect(keyIdOfSentinel(KEYRING_CREDENTIAL_PREFIX)).toBe("")
  })
})

describe("save / load / delete round-trip", () => {
  it("persists a credential pair under the given keyId", async () => {
    await saveTurnCredential("k-1", { username: "alice", credential: "s3cret" })
    expect(await loadTurnCredential("k-1")).toEqual({
      username: "alice",
      credential: "s3cret",
    })
  })
  it("returns null for an absent keyId", async () => {
    expect(await loadTurnCredential("missing")).toBe(null)
  })
  it("delete is idempotent", async () => {
    await saveTurnCredential("k-1", { username: "alice", credential: "s3cret" })
    await deleteTurnCredential("k-1")
    expect(await loadTurnCredential("k-1")).toBe(null)
    await deleteTurnCredential("k-1") // again — no throw
  })
  it("overwrite replaces the previous value", async () => {
    await saveTurnCredential("k-1", { username: "alice", credential: "old" })
    await saveTurnCredential("k-1", { username: "alice2", credential: "new" })
    expect(await loadTurnCredential("k-1")).toEqual({
      username: "alice2",
      credential: "new",
    })
  })
})

describe("resolveTurnServerCredentials", () => {
  it("passes plain entries through unchanged", async () => {
    const input: RTCIceServer[] = [
      { urls: "stun:stun.example.com:3478" },
      {
        urls: "turn:turn.example.com:3478",
        username: "alice",
        credential: "s3cret",
      },
    ]
    const out = await resolveTurnServerCredentials(input)
    expect(out).toEqual(input)
  })

  it("resolves a single keyring sentinel into the real credential", async () => {
    await saveTurnCredential("k-1", { username: "alice", credential: "s3cret" })
    const out = await resolveTurnServerCredentials([
      {
        urls: "turn:turn.example.com:3478",
        username: "ignored", // overwritten by keyring value
        credential: "kr:k-1",
      },
    ])
    expect(out).toEqual([
      {
        urls: "turn:turn.example.com:3478",
        username: "alice",
        credential: "s3cret",
      },
    ])
  })

  it("strips credentials when the keyring entry is missing", async () => {
    const out = await resolveTurnServerCredentials([
      {
        urls: "turn:turn.example.com:3478",
        username: "alice",
        credential: "kr:gone",
      },
    ])
    expect(out).toEqual([{ urls: "turn:turn.example.com:3478" }])
  })

  it("resolves a mix of plain + keyring entries in stable order", async () => {
    await saveTurnCredential("k-1", { username: "alice", credential: "s3cret" })
    await saveTurnCredential("k-2", { username: "bob", credential: "h0nk" })
    const out = await resolveTurnServerCredentials([
      { urls: ["stun:stun.example.com:3478"] },
      {
        urls: "turn:turn-a.example.com:3478",
        username: "ignored",
        credential: "kr:k-1",
      },
      { urls: "turn:plain.example.com:3478", username: "u", credential: "p" },
      {
        urls: "turn:turn-b.example.com:3478",
        username: "ignored",
        credential: "kr:k-2",
      },
    ])
    expect(out).toHaveLength(4)
    expect(out[0]).toEqual({ urls: ["stun:stun.example.com:3478"] })
    expect(out[1]).toMatchObject({ username: "alice", credential: "s3cret" })
    expect(out[2]).toEqual({
      urls: "turn:plain.example.com:3478",
      username: "u",
      credential: "p",
    })
    expect(out[3]).toMatchObject({ username: "bob", credential: "h0nk" })
  })
})

describe("CapacitorSecureStore package name", () => {
  it("surfaces native read and removal failures instead of dropping TURN credentials", async () => {
    const realCap = (window as { Capacitor?: unknown }).Capacitor
    const failure = new Error("Secure storage read failed")
    try {
      __setTurnCredentialBackend(null)
      ;(window as { Capacitor?: unknown }).Capacitor = {
        isNativePlatform: () => true,
        Plugins: {
          SecureStoragePlugin: {
            get: jest.fn().mockRejectedValue(failure),
            remove: jest.fn().mockRejectedValue(failure),
          },
        },
      }
      await expect(loadTurnCredential("synthetic")).rejects.toBe(failure)
      await expect(deleteTurnCredential("synthetic")).rejects.toBe(failure)
    } finally {
      if (realCap === undefined) delete (window as { Capacitor?: unknown }).Capacitor
      else (window as { Capacitor?: unknown }).Capacitor = realCap
      __setTurnCredentialBackend(null)
    }
  })

  // Regression gate for the wrong-name bug
  // (`@capacitor-community/secure-storage-plugin`). The dynamic import in
  // A MODULE_NOT_FOUND here prevents TURN credentials from persisting on
  // mobile. The audit caught this once; this assertion keeps it from coming back.
  //
  // The package name MUST match `mobile/package.json`'s installed entry
  // because Capacitor builds resolve modules through the mobile workspace.
  it("imports the package name that mobile/package.json actually installs", async () => {
    const src = await fs.readFile(path.join(__dirname, "turn-credentials.ts"), "utf8")
    // The loader uses a `const moduleId = "..."` indirection (mirrors
    // lib/tauri/companion-storage.ts) so the literal can appear either
    // inline or aliased. Either form must use the correct package.
    expect(src).toContain('"capacitor-secure-storage-plugin"')
    expect(src).not.toContain("@capacitor-community/secure-storage-plugin")

    const mobilePkgPath = path.join(__dirname, "..", "..", "mobile", "package.json")
    const mobilePkgRaw = await fs.readFile(mobilePkgPath, "utf8")
    const mobilePkg = JSON.parse(mobilePkgRaw) as {
      dependencies?: Record<string, string>
    }
    expect(mobilePkg.dependencies?.["capacitor-secure-storage-plugin"]).toBeDefined()
    expect(mobilePkg.dependencies?.["@capacitor-community/secure-storage-plugin"]).toBeUndefined()
  })

  it("persists through window.Capacitor.Plugins.SecureStoragePlugin on device", async () => {
    // Regression for the on-device persistence bug: the loader must read the
    // proxy `registerNativePlugins()` registers at boot, not rely on a bare
    // dynamic import that never resolves in the static-export WebView.
    const realCap = (window as { Capacitor?: unknown }).Capacitor
    const secureStore = new Map<string, string>()
    try {
      // Force the runtime to pick CapacitorSecureStore: clear the injected
      // backend, present as a native Capacitor platform, expose the proxy.
      __setTurnCredentialBackend(null)
      ;(
        window as unknown as {
          Capacitor: { isNativePlatform: () => boolean; Plugins: Record<string, unknown> }
        }
      ).Capacitor = {
        isNativePlatform: () => true,
        Plugins: {
          SecureStoragePlugin: {
            async set(opts: { key: string; value: string }) {
              secureStore.set(opts.key, opts.value)
              return { value: true }
            },
            async get(opts: { key: string }) {
              if (!secureStore.has(opts.key)) throw new Error("Item with given key does not exist")
              return { value: secureStore.get(opts.key)! }
            },
            async remove(opts: { key: string }) {
              secureStore.delete(opts.key)
              return { value: true }
            },
          },
        },
      }

      await saveTurnCredential("k-dev", { username: "alice", credential: "s3cret" })
      // Stored under the namespaced key in the secure store…
      expect(secureStore.get("webrtc-turn.k-dev")).toBe(
        JSON.stringify({ username: "alice", credential: "s3cret" })
      )
      // …and reads back through the same plugin proxy.
      expect(await loadTurnCredential("k-dev")).toEqual({ username: "alice", credential: "s3cret" })
    } finally {
      if (realCap === undefined) delete (window as { Capacitor?: unknown }).Capacitor
      else (window as { Capacitor?: unknown }).Capacitor = realCap
      __setTurnCredentialBackend(null)
    }
  })
})

describe("F26/F31: sealing synced TURN credentials and enforcing expiry", () => {
  it("seals plaintext synced credentials into secure storage and replaces them with kr: sentinels (F31)", async () => {
    const { sealed, obsoleteKeyIds } = await sealSyncedTurnServers([
      { urls: "turn:relay.example:3478", username: "sync-u", credential: "sync-pass" },
    ])
    expect(obsoleteKeyIds).toEqual([])
    expect(sealed).toHaveLength(1)
    expect(sealed[0].username).toBeUndefined()
    expect(isKeyringSentinel(String(sealed[0].credential))).toBe(true)
    expect(JSON.stringify(sealed)).not.toContain("sync-pass")
    expect(JSON.stringify(sealed)).not.toContain("sync-u")

    const resolved = await resolveTurnServerCredentials(sealed)
    expect(resolved).toEqual([
      { urls: "turn:relay.example:3478", username: "sync-u", credential: "sync-pass" },
    ])
  })

  it("drops ephemeral TURN entries whose expiresAt has passed (F26)", async () => {
    const { sealed } = await sealSyncedTurnServers([
      {
        urls: "turn:expired.example:3478",
        username: "u1",
        credential: "p1",
        expiresAt: 5_000,
      },
      {
        urls: "turn:live.example:3478",
        username: "u2",
        credential: "p2",
        expiresAt: 15_000,
      },
    ])
    const resolved = await resolveTurnServerCredentials(sealed, 10_000)
    expect(resolved).toEqual([{ urls: "turn:live.example:3478", username: "u2", credential: "p2" }])
  })

  it("uses localTransport on Tauri so desktop-driving-remote-Host keeps TURN secrets local (F31)", async () => {
    const src = await fs.readFile(path.join(__dirname, "turn-credentials.ts"), "utf8")
    expect(src).toContain("localTransport ?? transport")
  })
})
