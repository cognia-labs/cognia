/** @jest-environment node */
import { execFile, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"

import { build } from "esbuild"

import { installProcessProxy } from "./process-proxy"

const REPO_ROOT = path.resolve(__dirname, "../../..")

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return (server.address() as AddressInfo).port
}

describe("installProcessProxy", () => {
  it("does nothing without a proxy", async () => {
    const before = globalThis.fetch
    await installProcessProxy({} as NodeJS.ProcessEnv)
    await installProcessProxy({} as NodeJS.ProcessEnv, { bun: "1.4.0" })
    expect(globalThis.fetch).toBe(before)
  })

  it.each([{}, { bun: "1.4.0" }])(
    "refuses an unusable proxy instead of going direct (%j)",
    async (runtime) => {
      await expect(
        installProcessProxy({ HTTPS_PROXY: "not a url" } as unknown as NodeJS.ProcessEnv, runtime)
      ).rejects.toThrow("PROXY_INVALID_CONFIG")
    }
  )

  // In a child: the dispatcher is process-wide, and Jest's sandbox has its own
  // globals, so only a real process shows which route `fetch` takes. Bun is the
  // packaged executable's runtime; the case is skipped where it is not installed.
  const bun = spawnSync("bun", ["--version"]).status === 0 ? "bun" : null
  const runtimes: Array<[string, string]> = [["Node", process.execPath]]
  if (bun) runtimes.push(["Bun", bun])
  it.each(runtimes)(
    "sends %s's fetch by the policy, never to this machine",
    async (_name, bin) => {
      const seen: string[] = []
      const proxy = http.createServer((request, response) => {
        seen.push(`${request.method} ${request.url}`)
        response.end("proxied")
      })
      proxy.on("connect", (request, socket) => {
        seen.push(`CONNECT ${request.url}`)
        socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
      })
      const local = http.createServer((_request, response) => response.end("direct"))
      const [proxyPort, localPort] = await Promise.all([listen(proxy), listen(local)])
      const endpoint = `http://127.0.0.1:${proxyPort}`
      const directory = mkdtempSync(path.join(tmpdir(), "cognia-process-proxy-"))
      const script = path.join(directory, "probe.cjs")
      await build({
        stdin: {
          contents: `
          import { installProcessProxy, routeProcessFetch } from "./process-proxy"
          const get = (url) => fetch(url).then((r) => r.text(), () => "failed")
          installProcessProxy().then(async () => {
            const results = [
              await get("http://127.0.0.1:${localPort}/"),
              await get("https://collector.test/v1/logs"),
              await get("https://api.internal.test/"),
            ]
            await routeProcessFetch(null)
            if (process.versions.bun) results.push(await get("https://after-off.test/"))
            console.log(JSON.stringify(results))
          })
        `,
          resolveDir: __dirname,
          loader: "ts",
        },
        alias: { "@": REPO_ROOT },
        bundle: true,
        platform: "node",
        format: "cjs",
        outfile: script,
      })
      try {
        const stdout = await new Promise<string>((resolve, reject) => {
          execFile(
            bin,
            [script],
            {
              env: {
                PATH: process.env.PATH,
                HTTP_PROXY: endpoint,
                HTTPS_PROXY: endpoint,
                NO_PROXY: "internal.test",
              } as unknown as NodeJS.ProcessEnv,
              timeout: 20_000,
            },
            (error, out, stderr) => (error ? reject(new Error(stderr)) : resolve(out))
          )
        })
        expect(JSON.parse(stdout).slice(0, 3)).toEqual(["direct", "failed", "failed"])
        expect(seen).toEqual(["CONNECT collector.test:443"])
      } finally {
        proxy.close()
        local.close()
        rmSync(directory, { recursive: true, force: true })
      }
    },
    30_000
  )
})
