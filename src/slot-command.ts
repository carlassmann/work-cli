import fs from "node:fs/promises"
import os from "node:os"
import net from "node:net"
import { spawn } from "node:child_process"
import { ensureDaemon, sendDaemon } from "./daemon-client.js"
import { parseArgs } from "./parse.js"
import { errResult, ok } from "./result.js"
import { pidNamespace, processElapsedMs, processStartTicks } from "./shell.js"
import { daemonSocketFile } from "./state.js"
import { DAEMON_PROTOCOL_VERSION } from "./types.js"
import type { Result } from "./result.js"
import type { PoolStatus, SlotClientMessage, SlotEvent, SlotLease, SlotRequest } from "./types.js"

const USAGE = `usage:
  work slot [<pool>] [--key <key>] [--handoff-pid-file <file>] -- <command...>
  work slot status [--json]`
const DEFAULT_POOL = "default"
const REPORT_INTERVAL_MS = 10_000
const RECONNECT_DELAY_MS = 500
const MAX_RECONNECTS = 20

type SlotOptions = { pool: string; label: string; key?: string; rejoinLease?: string }

export async function runSlot(args: ReadonlyArray<string>): Promise<Result<void>> {
  const parsed = parseArgs(args, {
    flags: { key: { type: "value" }, "handoff-pid-file": { type: "value" }, json: { type: "boolean" } },
    acceptRest: true,
  })
  if (!parsed.ok) return parsed
  const [named, extra] = parsed.value.positional
  const command = parsed.value.rest
  if (named === "status") return extra || command ? errResult("CLIError", USAGE) : printStatus(parsed.value.flags.json)
  if (extra || !command || command.length === 0) return errResult("CLIError", USAGE)

  const { key } = parsed.value.flags
  const options = { pool: named ?? DEFAULT_POOL, label: command.join(" "), ...(key ? { key } : {}) }
  return runInSlot(options, command, parsed.value.flags["handoff-pid-file"])
}

function leaseEnvName(pool: string) {
  return `WORK_SLOT_${pool.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`
}

async function runInSlot(options: SlotOptions, command: ReadonlyArray<string>, handoffPidFile: string | undefined): Promise<Result<void>> {
  const acquired = await acquireSlot(options)
  if (!acquired.ok) return acquired
  let slot = acquired.value
  // When workd restarts, the slot lives on through its persisted holders; rejoin it at once,
  // so a hand-off after the command exits still finds it.
  let rejoining: Promise<unknown> = Promise.resolve()
  const rejoinWhenLost = (current: Slot) => void current.lost.then(() => {
    rejoining = acquireSlot({ ...options, rejoinLease: current.lease }).then((rejoined) => {
      if (!rejoined.ok) return
      slot = rejoined.value
      rejoinWhenLost(slot)
      if (child.pid && child.exitCode === null) return slot.hold(child.pid, ownGroup)
    })
  })
  rejoinWhenLost(slot)

  // Agents run commands without a terminal; there an own process group lets the slot cover
  // everything the command starts. At a terminal the command must stay in the foreground group.
  const ownGroup = !process.stdin.isTTY
  const spawnedAt = Date.now()
  const child = spawn(command[0]!, command.slice(1), {
    stdio: "inherit",
    detached: ownGroup,
    env: { ...process.env, [leaseEnvName(options.pool)]: slot.lease, WORK_POOL_LIMIT: String(slot.limit) },
  })
  const childStart = child.pid ? processStartTicks(child.pid) : null
  const exited = new Promise<{ code: number; error?: Error }>((resolve) => {
    child.on("error", (error) => resolve({ code: 127, error }))
    child.on("exit", (code, signal) => resolve({ code: code ?? 128 + signalNumber(signal) }))
  })
  const forwardSignal = (signal: NodeJS.Signals) => {
    try {
      process.kill(ownGroup ? -child.pid! : child.pid!, signal)
    } catch {}
  }
  // At a terminal, Ctrl-C and hangups already reach the child through the foreground group;
  // the client ignores them and exits with the command.
  const ignoreSignal = () => {}
  const forwarded = ownGroup ? ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const : ["SIGTERM"] as const
  const ignored = ownGroup ? [] : ["SIGINT", "SIGHUP", "SIGQUIT"] as const
  for (const signal of forwarded) process.on(signal, forwardSignal)
  for (const signal of ignored) process.on(signal, ignoreSignal)

  if (child.pid) await slot.hold(child.pid, ownGroup)

  const exit = await exited
  for (const signal of forwarded) process.off(signal, forwardSignal)
  for (const signal of ignored) process.off(signal, ignoreSignal)
  if (exit.error) console.error(`work slot: ${exit.error.message}`)

  // Hold the slot for a daemon the command started, even when the command failed;
  // a command that never started cannot have started one.
  if (handoffPidFile && !exit.error) {
    const pid = await startedDaemonPid(handoffPidFile, spawnedAt, childStart)
    await rejoining
    if (pid !== null) {
      const held = await slot.hold(pid, false)
      if (!held.ok) console.error(`work slot: could not hold the slot for pid ${pid}: ${held.error.message}`)
    }
  }
  await slot.close()
  process.exit(exit.code)
}

function signalNumber(signal: NodeJS.Signals | null) {
  return signal ? os.constants.signals[signal] : 0
}

// A stale PID file can name an unrelated process; only one started after the command counts.
async function startedDaemonPid(file: string, spawnedAt: number, childStart: number | null) {
  let pid: number
  try {
    pid = Number((await fs.readFile(file, "utf8")).trim())
  } catch {
    return null
  }
  if (!Number.isInteger(pid) || pid <= 1) return null
  const pidStart = processStartTicks(pid)
  if (childStart !== null && pidStart !== null) return pidStart >= childStart ? pid : null
  const elapsed = await processElapsedMs(pid)
  // ps reports whole seconds.
  return elapsed !== null && elapsed <= Date.now() - spawnedAt + 1000 ? pid : null
}

type Slot = {
  lease: string
  limit: number
  hold: (pid: number, group: boolean) => Promise<Result<void>>
  close: () => Promise<void>
  // Resolves when workd drops the connection while the slot is in use.
  lost: Promise<void>
}

// A waiter whose workd restarts rejoins the queue at its old place instead of failing.
async function acquireSlot(options: SlotOptions): Promise<Result<Slot>> {
  const queuedAt = new Date().toISOString()
  let lastReport = 0
  const report = (message: string) => {
    if (Date.now() - lastReport < REPORT_INTERVAL_MS) return
    lastReport = Date.now()
    console.error(`work slot: ${message}`)
  }

  for (let attempt = 1; ; attempt++) {
    const daemon = await ensureDaemon()
    if (!daemon.ok) return daemon
    const connection = await connectSlot(options, queuedAt, report)
    if (connection.ok || attempt >= MAX_RECONNECTS) return connection
    report(`lost workd while waiting for ${options.pool} (${connection.error.message}); rejoining`)
    await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS))
  }
}

function connectSlot(options: SlotOptions, queuedAt: string, report: (message: string) => void): Promise<Result<Slot>> {
  const inheritedLease = options.rejoinLease ?? process.env[leaseEnvName(options.pool)]
  const request: SlotRequest & { version: number } = {
    type: "slotAcquire",
    version: DAEMON_PROTOCOL_VERSION,
    pool: options.pool,
    clientPid: process.pid,
    cwd: process.cwd(),
    label: options.label,
    queuedAt,
    ...(options.key ? { key: options.key } : {}),
    ...(inheritedLease ? { inheritedLease } : {}),
  }

  return new Promise((resolve) => {
    const socket = net.createConnection(daemonSocketFile())
    const pendingReplies: Array<(event: SlotEvent) => void> = []
    let granted = false
    let closing = false
    let markLost = () => {}
    const lost = new Promise<void>((resolve) => { markLost = resolve })
    let buffer = ""

    socket.setEncoding("utf8")
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`))
    socket.on("error", (cause) => {
      if (!granted) resolve(errResult("DaemonError", cause.message))
    })
    socket.on("close", () => {
      if (!granted) resolve(errResult("DaemonError", "connection closed"))
      else if (!closing) markLost()
      for (const reply of pendingReplies.splice(0)) reply({ event: "error", error: "workd closed the connection" })
    })
    socket.on("data", (chunk) => {
      buffer += chunk
      let newline: number
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const event = JSON.parse(buffer.slice(0, newline)) as SlotEvent
        buffer = buffer.slice(newline + 1)
        if (event.event === "queued") {
          report(`waiting for ${options.pool} (position ${event.position}; held by ${describeHolders(event.holders)})`)
        } else if (event.event === "granted" && !granted) {
          granted = true
          resolve(ok(slotHandle(event.lease, event.limit)))
        } else {
          pendingReplies.shift()?.(event)
        }
      }
    })

    const slotHandle = (lease: string, limit: number): Slot => ({
      lease,
      limit,
      hold: (pid, group) => new Promise((done) => {
        if (socket.destroyed) return done(errResult("DaemonError", "workd closed the connection"))
        pendingReplies.push((event) => {
          if (event.event === "held") done(ok(undefined))
          else done(errResult("DaemonError", event.event === "error" ? event.error : `unexpected slot event ${event.event}`))
        })
        const namespace = pidNamespace("self")
        const message: SlotClientMessage = { type: "hold", pid, group, ...(namespace ? { pidNamespace: namespace } : {}) }
        socket.write(`${JSON.stringify(message)}\n`)
      }),
      close: () => new Promise<void>((done) => {
        closing = true
        const message: SlotClientMessage = { type: "done" }
        socket.end(`${JSON.stringify(message)}\n`, () => done())
      }),
      lost,
    })
  })
}

function describeHolders(holders: Array<SlotLease>) {
  return holders.map((lease) => lease.label).join(", ") || "nobody"
}

async function printStatus(json: boolean): Promise<Result<void>> {
  const daemon = await ensureDaemon()
  if (!daemon.ok) return daemon
  const status = await sendDaemon({ type: "slotStatus" })
  if (!status.ok) return status
  if (json) {
    console.log(JSON.stringify(status.value.data, null, 2))
    return ok(undefined)
  }
  if (status.value.data.length === 0) console.log("no slots in use")
  for (const pool of status.value.data) console.log(formatPool(pool))
  return ok(undefined)
}

function formatPool(pool: PoolStatus) {
  const lines = [`${pool.pool}\t${pool.leases.length}/${pool.limit} held, ${pool.waiting.length} waiting`]
  for (const lease of pool.leases) lines.push(`  held\tpids ${lease.holders.map((holder) => holder.pid).join(",") || "-"}\t${lease.key ?? "-"}\t${lease.label}\t${lease.cwd}\tsince ${lease.grantedAt}`)
  for (const waiter of pool.waiting) lines.push(`  wait\tpid ${waiter.clientPid}\t${waiter.key ?? "-"}\t${waiter.label}\t${waiter.cwd}\tsince ${waiter.queuedAt}`)
  return lines.join("\n")
}
