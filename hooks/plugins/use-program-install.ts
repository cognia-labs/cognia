"use client"

/**
 * Install the missing programs of a plugin from the place that names them: the
 * install review and the dependency list. One command runs at a time, in a
 * terminal that the caller shows, and `check` is called while it runs because
 * the shell says nothing when an installer that asks questions is done.
 */

import { useCallback, useEffect, useRef, useState } from "react"

import {
  findProgramInstall,
  type ProgramInstall,
  type UnmetProgram,
} from "@/lib/plugin/cli-tools/binary-status"
import { canRunProgramInstall, runProgramInstall } from "./run-program-install"

export const CHECK_INTERVAL_MS = 4_000
/** A large package takes minutes. After this the user can still check by hand. */
export const CHECK_LIMIT_MS = 15 * 60_000

export interface ProgramInstallRun {
  program: string
  command: string
  /** Terminal session that the command runs in. */
  sessionId: string
}

export interface UseProgramInstall {
  /** The command per program, for those that can be installed from here. */
  commands: Readonly<Record<string, ProgramInstall>>
  run: ProgramInstallRun | null
  /** The program of the running command is still missing and is being looked for. */
  waiting: boolean
  /** The terminal did not start. */
  failed: boolean
  install: (program: string) => Promise<void>
}

export function useProgramInstall(
  missing: readonly UnmetProgram[],
  check: () => Promise<unknown>
): UseProgramInstall {
  const [commands, setCommands] = useState<Record<string, ProgramInstall>>({})
  const [run, setRun] = useState<ProgramInstallRun | null>(null)
  const [expired, setExpired] = useState(false)
  const [failed, setFailed] = useState(false)
  const starting = useRef(false)

  const packagesKey = JSON.stringify(missing.map(({ name, packages }) => [name, packages]))
  useEffect(() => {
    if (!canRunProgramInstall()) return
    let cancelled = false
    const programs = JSON.parse(packagesKey) as Array<[string, UnmetProgram["packages"]]>
    void Promise.all(
      programs.map(async ([name, packages]) => [name, await findProgramInstall({ packages })])
    ).then((found) => {
      if (!cancelled) setCommands(Object.fromEntries(found.filter(([, install]) => install)))
    })
    return () => {
      cancelled = true
    }
  }, [packagesKey])

  const waiting = !!run && !expired && missing.some(({ name }) => name === run.program)
  const checkRef = useRef(check)
  useEffect(() => {
    checkRef.current = check
  }, [check])
  const sessionId = run?.sessionId
  useEffect(() => {
    if (!waiting) return
    let timer: ReturnType<typeof setTimeout>
    let stopped = false
    const next = () => {
      timer = setTimeout(async () => {
        await checkRef.current().catch(() => undefined)
        if (!stopped) next()
      }, CHECK_INTERVAL_MS)
    }
    next()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [waiting, sessionId])
  useEffect(() => {
    if (!sessionId) return
    const limit = setTimeout(() => setExpired(true), CHECK_LIMIT_MS)
    return () => clearTimeout(limit)
  }, [sessionId])

  const install = useCallback(
    async (program: string) => {
      const command = commands[program]?.command
      if (!command || starting.current) return
      starting.current = true
      setFailed(false)
      try {
        const session = await runProgramInstall(program, command)
        setExpired(false)
        setRun({ program, command, sessionId: session })
      } catch (error) {
        console.warn(`[plugin-programs] the install of ${program} did not start:`, error)
        setFailed(true)
      } finally {
        starting.current = false
      }
    },
    [commands]
  )

  return { commands, run, waiting, failed, install }
}
