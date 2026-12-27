"use client"

/**
 * What can be previewed from this computer, as one list: dev servers already
 * listening, the project's launch configurations that are not running yet
 * (`.cognia/launch.json` or `.claude/launch.json` in the task's working
 * directory), and the files and folders Cognia is serving.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { useEffectiveCwd } from "@/hooks/chat/use-effective-cwd"
import {
  launchPort,
  loadLaunchConfigs,
  startLaunchConfiguration,
  type LaunchConfigFile,
  type LaunchConfiguration,
  type LaunchOutcome,
} from "@/lib/browser/launch-config"
import {
  detectDevServers,
  servedLocalFiles,
  subscribeServedLocalFiles,
  type DevServer,
  type ServedLocalFile,
} from "@/lib/browser/local-content-client"
import { getSession } from "@/lib/db/sessions"

interface Loaded {
  root: string | null
  /** Sorted by port; null when this computer's listeners could not be read. */
  servers: DevServer[] | null
  file: LaunchConfigFile | null
  launchError: string | null
}

export interface LocalPreviews {
  loading: boolean
  servers: DevServer[]
  serversFailed: boolean
  /** Launch configurations no listed server already stands for. */
  configurations: LaunchConfiguration[]
  /** Ports that answer, for a configuration that opens its own page there. */
  listening: ReadonlySet<number>
  /** Launch entries skipped as malformed. */
  invalid: number
  launchError: string | null
  served: readonly ServedLocalFile[]
  /** The task has a working directory a launch file could live in. */
  hasProject: boolean
  /** Name of the configuration being started. */
  starting: string | null
  refresh: () => Promise<void>
  /** Start a configuration; null when leaving the view cancelled the wait. */
  start: (config: LaunchConfiguration) => Promise<LaunchOutcome | null>
}

async function load(root: string | null): Promise<Loaded> {
  const [servers, launch] = await Promise.all([
    detectDevServers().then(
      (found) => [...found].sort((a, b) => a.port - b.port),
      () => null
    ),
    root
      ? loadLaunchConfigs(root).then(
          (file) => ({ file, launchError: null }),
          (error: unknown) => ({
            file: null,
            launchError: error instanceof Error ? error.message : String(error),
          })
        )
      : { file: null, launchError: null },
  ])
  return { root, servers, ...launch }
}

const NO_SERVERS: DevServer[] = []

export function useLocalPreviews(sessionId: string | null): LocalPreviews {
  // The row itself: `useSessionStore` is the plugin API's cache and stays empty
  // until a plugin asks for it. `undefined` is "not read yet".
  const session = useLiveQuery(
    async () => (sessionId ? ((await getSession(sessionId)) ?? null) : null),
    [sessionId]
  )
  const cwd = useEffectiveCwd(session)
  const root = session ? cwd : null
  const sessionRead = session !== undefined
  const served = useSyncExternalStore(subscribeServedLocalFiles, servedLocalFiles, servedLocalFiles)
  const [latest, setLatest] = useState<Loaded | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [starting, setStarting] = useState<string | null>(null)
  const latestLoad = useRef(0)
  const abort = useRef<AbortController | null>(null)

  // Only the newest load may answer: switching tasks changes the root while an
  // older read is still running.
  const refresh = useCallback(async () => {
    const id = ++latestLoad.current
    setRefreshing(true)
    const next = await load(root)
    if (id !== latestLoad.current) return
    setLatest(next)
    setRefreshing(false)
  }, [root])

  useEffect(() => {
    // Until the row is read, no root means "unknown", not "none".
    if (!sessionRead) return
    const id = ++latestLoad.current
    void load(root).then((next) => {
      if (id !== latestLoad.current) return
      setLatest(next)
      setRefreshing(false)
    })
    return () => {
      latestLoad.current += 1
    }
  }, [root, sessionRead])

  useEffect(() => () => abort.current?.abort(), [])

  const start = useCallback(
    async (config: LaunchConfiguration) => {
      if (!root || !sessionId || abort.current) return null
      const controller = new AbortController()
      abort.current = controller
      setStarting(config.name)
      try {
        const outcome = await startLaunchConfiguration({
          config,
          root,
          chatSessionId: sessionId,
          signal: controller.signal,
        })
        return controller.signal.aborted ? null : outcome
      } finally {
        abort.current = null
        if (!controller.signal.aborted) {
          setStarting(null)
          void refresh()
        }
      }
    },
    [refresh, root, sessionId]
  )

  // What was read for another task's directory is not this one's.
  const loaded = latest?.root === root ? latest : null
  const servers = loaded?.servers ?? NO_SERVERS
  const listening = new Set(servers.map((server) => server.port))
  return {
    loading: refreshing || loaded === null,
    servers,
    serversFailed: loaded !== null && loaded.servers === null,
    // A running configuration is the server's row, unless it names a page of
    // its own to open there.
    configurations: (loaded?.file?.configurations ?? []).filter((config) => {
      const port = launchPort(config)
      return config.url !== null || port === null || !listening.has(port)
    }),
    listening,
    invalid: loaded?.file?.invalid ?? 0,
    launchError: loaded?.launchError ?? null,
    served,
    hasProject: root !== null,
    starting,
    refresh,
    start,
  }
}
